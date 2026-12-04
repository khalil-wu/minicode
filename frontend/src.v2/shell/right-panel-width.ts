// Right panel width bounds for the app shell.
// Allow graceful compression down to 240px on narrow viewports so dual sidebars never crush the center pane.
export const rightPanelMinimumWidth = (mainContentWidth: number) =>
  mainContentWidth > 0 && mainContentWidth < 672
    ? Math.max(240, Math.min(320, Math.floor(mainContentWidth * 0.44)))
    : 320;

export const rightPanelMaximumWidth = (mainContentWidth: number) => {
  const minWidth = rightPanelMinimumWidth(mainContentWidth);
  return Math.max(minWidth, mainContentWidth - 352);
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

export const rightPanelWidthRatio = (width: number, mainContentWidth: number) => {
  const minWidth = rightPanelMinimumWidth(mainContentWidth);
  const range = rightPanelMaximumWidth(mainContentWidth) - minWidth;
  return range === 0 ? 0 : Math.max(0, Math.min(1, (width - minWidth) / range));
};

export const rightPanelWidthFromRatio = (ratio: number, mainContentWidth: number) => {
  const minWidth = rightPanelMinimumWidth(mainContentWidth);
  return minWidth + ratio * (rightPanelMaximumWidth(mainContentWidth) - minWidth);
};
