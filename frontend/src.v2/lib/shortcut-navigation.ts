export type LinkClickModifiers = Pick<MouseEvent, "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;
export type ExternalBrowserLinkShortcut = "unassigned" | "primary" | "alt" | "primaryShift";
export type PrimaryNumberShortcutTarget = "tabs" | "sidebar";

// 897228.AGyq.u_ and bmeX.R. Recent slots do not follow the primary target.
const positions = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
const recentPositions = [1, 2, 3, 4, 5, 6] as const;
export const NUMBER_SHORTCUT_GROUPS = [
  { id: "tabs", target: "tabs", description: "focusTab", commandIds: positions.map(i => `focusTab${i}` as const) },
  { id: "chats", target: "sidebar", description: "threadSlot", commandIds: positions.map(i => `thread${i}` as const) },
  { id: "recentChats", target: null, description: "recentThreadSlot", commandIds: recentPositions.map(i => `recentThread${i}` as const) },
] as const;
export type NumberShortcutGroup = typeof NUMBER_SHORTCUT_GROUPS[number];
export type NumberShortcutId = NumberShortcutGroup["commandIds"][number];
const numberGroups = new Map<string, NumberShortcutGroup>();
for (const group of NUMBER_SHORTCUT_GROUPS) for (const id of group.commandIds) numberGroups.set(id, group);
export const numberShortcutGroup = (command: string) => numberGroups.get(command);
export const numberGroupSettingId = (group: NumberShortcutGroup) => "keyboard-shortcut-number-" + (group.id === "tabs" ? "preference" : group.id);

export function numberShortcutBinding(group: NumberShortcutGroup, digit: number, primary: PrimaryNumberShortcutTarget,
  mac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac")): string {
  const modifier = !group.target ? "Mod+Alt" : group.target === primary ? "Mod" : mac ? "Ctrl" : "Alt";
  return modifier + "+Digit" + digit;
}

const APPLE_PLATFORM_RE = /Mac|iPhone|iPad|iPod/i;

export function isPrimaryModifierClick(
  event: Pick<LinkClickModifiers, "ctrlKey" | "metaKey">,
  mac = APPLE_PLATFORM_RE.test(navigator.platform),
): boolean {
  return mac ? event.metaKey : event.ctrlKey;
}

export function resolveWebLinkClickDisposition(
  event: Pick<LinkClickModifiers, "ctrlKey" | "metaKey" | "shiftKey"> & { button?: number },
  mac = APPLE_PLATFORM_RE.test(navigator.platform),
): "new-tab" | "new-background-tab" | undefined {
  if (isPrimaryModifierClick(event, mac) || event.button === 1) {
    return event.shiftKey ? "new-tab" : "new-background-tab";
  }
  return undefined;
}

export function matchesExternalBrowserClick(event: LinkClickModifiers, shortcut: ExternalBrowserLinkShortcut, mac = APPLE_PLATFORM_RE.test(navigator.platform)): boolean {
  const primary = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (shortcut === "alt") return event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  if (shortcut === "primary" || shortcut === "primaryShift") return primary && !event.altKey && event.shiftKey === (shortcut === "primaryShift");
  return false;
}

export function numberedShortcut(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">, primaryTarget: PrimaryNumberShortcutTarget, mac = /Mac/i.test(navigator.platform)): { target: PrimaryNumberShortcutTarget; index: number } | null {
  if (!/^[1-9]$/.test(event.key) || event.shiftKey) return null;
  const primary = mac ? event.metaKey && !event.ctrlKey && !event.altKey : event.ctrlKey && !event.metaKey && !event.altKey;
  const secondary = mac ? event.ctrlKey && !event.metaKey && !event.altKey : event.altKey && !event.ctrlKey && !event.metaKey;
  if (!primary && !secondary) return null;
  return { target: primary ? primaryTarget : primaryTarget === "tabs" ? "sidebar" : "tabs", index: Number(event.key) - 1 };
}

export function formatNumberedShortcut(
  target: PrimaryNumberShortcutTarget,
  primaryTarget: PrimaryNumberShortcutTarget,
  digit: number,
  mac = /Mac/i.test(navigator.platform),
): string {
  const usesPrimary = target === primaryTarget;
  if (mac) return `${usesPrimary ? "⌘" : "⌃"}${digit}`;
  return `${usesPrimary ? "Ctrl+" : "Alt+"}${digit}`;
}
