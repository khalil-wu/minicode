export interface PanelCompositeSize {
  id: string;
  width: number;
}

export const PANEL_OVERFLOW_ACTION_WIDTH = 44;

/** VS Code CompositeBar.updateCompositeSwitcher: measured prefix, active item, overflow. */
export function selectVisiblePanelComposites(
  items: readonly PanelCompositeSize[],
  activeId: string,
  availableWidth: number,
  overflowWidth = PANEL_OVERFLOW_ACTION_WIDTH,
): string[] {
  const visible: PanelCompositeSize[] = [];
  let used = 0;
  for (const item of items) {
    if (used + item.width > availableWidth) break;
    visible.push(item);
    used += item.width;
  }
  const active = items.find(item => item.id === activeId);
  if (active && !visible.some(item => item.id === activeId)) {
    visible.push(active);
    used += active.width;
  }
  while (used > availableWidth && visible.length) {
    const index = visible.length > 1 ? visible.length - 2 : 0;
    used -= visible.splice(index, 1)[0].width;
  }
  if (visible.length < items.length) used += overflowWidth;
  while (used > availableWidth && visible.length) {
    const index = visible.length > 1 && visible[visible.length - 1].id === activeId
      ? visible.length - 2 : visible.length - 1;
    used -= visible.splice(index, 1)[0].width;
  }
  return visible.map(item => item.id);
}
