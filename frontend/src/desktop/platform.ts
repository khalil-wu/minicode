export const isMacDesktop = (): boolean =>
  typeof window !== "undefined" && window.__MINICODE_RUNTIME__?.desktop?.platformInfo?.platform === "darwin";

export function getMacTitlebarInset(userAgent: string, isFullScreen: boolean): number {
  if (isFullScreen) return 0;
  const version = /mac os x (\d+)[_.](\d+)/i.exec(userAgent);
  return version && Number(version[1]) === 10 && Number(version[2]) <= 15 ? 82 : 92;
}
