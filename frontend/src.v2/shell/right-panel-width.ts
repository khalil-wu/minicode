import { isMacDesktop } from "../desktop/platform";
import type { AppMode } from "../stores/types";

// Desktop UYjW uses the unified bounds when the shell hosts workspace tabs.
// MiniCode's Code split and compact web layout keep their own sizing.
export const usesUnifiedTabSplit = (mode: AppMode) => isMacDesktop() && mode !== "code";

export const rightPanelMinimumWidth = (mainContentWidth: number, unified = false) =>
  !unified && mainContentWidth > 0 && mainContentWidth < 672
    ? Math.max(240, Math.min(320, Math.floor(mainContentWidth * 0.44)))
    : 320;

export const rightPanelMaximumWidth = (mainContentWidth: number, unified = false) => {
  const minWidth = rightPanelMinimumWidth(mainContentWidth, unified);
  return Math.max(minWidth, mainContentWidth - (unified ? 320 : 352));
};

// The native default combines the height/content and capped-width candidates;
// the persisted ratio owns subsequent viewport changes.
export const rightPanelDefaultWidth = (mainContentWidth: number, shellHeight: number) => {
  const minWidth = rightPanelMinimumWidth(mainContentWidth);
  return Math.max(minWidth, Math.min(shellHeight * 1.6, mainContentWidth - 500), Math.min(640, mainContentWidth - 352));
};

export const codeRightPanelDefaultWidth = (mainContentWidth: number, chatShare: number) => {
  const minWidth = rightPanelMinimumWidth(mainContentWidth);
  const maxWidth = rightPanelMaximumWidth(mainContentWidth);
  const clampedShare = Math.max(0.18, Math.min(0.82, chatShare));
  return Math.max(minWidth, Math.min(maxWidth, 640, Math.round(mainContentWidth * clampedShare)));
};

export const rightPanelWidthRatio = (width: number, mainContentWidth: number, unified = false) => {
  const minWidth = rightPanelMinimumWidth(mainContentWidth, unified);
  const range = rightPanelMaximumWidth(mainContentWidth, unified) - minWidth;
  return range === 0 ? 0 : Math.max(0, Math.min(1, (width - minWidth) / range));
};

export const rightPanelWidthFromRatio = (ratio: number, mainContentWidth: number, unified = false) => {
  const minWidth = rightPanelMinimumWidth(mainContentWidth, unified);
  return minWidth + ratio * (rightPanelMaximumWidth(mainContentWidth, unified) - minWidth);
};
