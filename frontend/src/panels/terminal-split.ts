export interface VisibleSplitPanes {
  primaryId: string | null;
  secondaryId: string | null;
}

export function resolveVisibleSplitPanes(
  activeId: string | null,
  splitId: string | null,
  sessionIds: readonly string[],
): VisibleSplitPanes {
  const validActive = activeId && sessionIds.includes(activeId) ? activeId : null;
  if (!validActive || !splitId || splitId === validActive || !sessionIds.includes(splitId)) {
    return { primaryId: validActive, secondaryId: null };
  }
  return { primaryId: validActive, secondaryId: splitId };
}

export function focusSplitPane(
  clickedId: string,
  activeId: string | null,
  splitId: string | null,
): { nextActiveId: string; nextSplitId: string | null } {
  if (clickedId === activeId) {
    return { nextActiveId: clickedId, nextSplitId: splitId };
  }
  if (splitId && clickedId === splitId && activeId) {
    return { nextActiveId: clickedId, nextSplitId: activeId };
  }
  return {
    nextActiveId: clickedId,
    nextSplitId: splitId && splitId !== clickedId ? splitId : null,
  };
}
