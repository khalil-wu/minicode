// iV9M.p4 and iV9M.Zt share the built-in set with the settings search catalog.
export const MACOS_SYSTEM_NOTIFICATION_SOUNDS = ["Basso", "Glass", "Ping", "Pop", "Purr", "Tink"] as const;

const builtinSounds = ["default", "classic", "none"] as const;
const macSounds = [...builtinSounds, ...MACOS_SYSTEM_NOTIFICATION_SOUNDS];

export function notificationSoundOptions(platform?: string) {
  return (platform === "darwin" ? macSounds : builtinSounds).map(value => ({
    value, labelId: `notifications.sound.${value.toLowerCase()}`,
  }));
}
