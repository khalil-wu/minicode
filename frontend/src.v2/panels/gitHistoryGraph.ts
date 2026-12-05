/**
 * Pure multi-lane SVG commit topology layout calculator for Git history rows.
 */

export interface GitGraphEdge {
  fromLane: number;
  toLane: number;
  colorIndex: number;
  isMerge: boolean;
}

export interface GitGraphRow {
  hash: string;
  lane: number;
  colorIndex: number;
  laneCount: number;
  incomingLanes: Array<{ lane: number; colorIndex: number }>;
  convergingEdges: GitGraphEdge[];
  outgoingEdges: GitGraphEdge[];
}

export const GIT_GRAPH_PALETTE: readonly string[] = [
  "var(--accent-primary)",
  "var(--state-success, #22c55e)",
  "var(--diff-add-text, #16a34a)",
  "var(--state-warning, #eab308)",
  "var(--diff-del-text, #ef4444)",
];

export function computeGitHistoryGraph(
  commits: readonly { hash: string; parents: readonly string[] }[],
): Map<string, GitGraphRow> {
  const rows = new Map<string, GitGraphRow>();
  const activeLanes: Array<string | null> = [];
  const laneColors: number[] = [];
  let nextColor = 0;

  const allocColor = () => {
    const c = nextColor % GIT_GRAPH_PALETTE.length;
    nextColor += 1;
    return c;
  };

  for (const commit of commits) {
    const incomingLanes: Array<{ lane: number; colorIndex: number }> = [];
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] !== null) {
        incomingLanes.push({ lane: i, colorIndex: laneColors[i] ?? 0 });
      }
    }

    let lane = activeLanes.indexOf(commit.hash);
    let colorIndex: number;
    if (lane === -1) {
      lane = activeLanes.indexOf(null);
      colorIndex = allocColor();
      if (lane === -1) {
        lane = activeLanes.length;
        activeLanes.push(commit.hash);
        laneColors.push(colorIndex);
      } else {
        activeLanes[lane] = commit.hash;
        laneColors[lane] = colorIndex;
      }
    } else {
      colorIndex = laneColors[lane] ?? 0;
    }

    const convergingEdges: GitGraphEdge[] = [];
    const convergedLanes = new Set<number>();
    // Collapse duplicate active lanes pointing at the same commit hash in the upper half.
    for (let i = 0; i < activeLanes.length; i++) {
      if (i !== lane && activeLanes[i] === commit.hash) {
        convergingEdges.push({
          fromLane: i,
          toLane: lane,
          colorIndex: laneColors[i] ?? colorIndex,
          isMerge: true,
        });
        convergedLanes.add(i);
        activeLanes[i] = null;
      }
    }
    const straightIncomingLanes = incomingLanes.filter((entry) => !convergedLanes.has(entry.lane));

    const outgoingEdges: GitGraphEdge[] = [];
    for (let i = 0; i < activeLanes.length; i++) {
      if (i !== lane && activeLanes[i] !== null && activeLanes[i] !== commit.hash) {
        outgoingEdges.push({
          fromLane: i,
          toLane: i,
          colorIndex: laneColors[i] ?? 0,
          isMerge: false,
        });
      }
    }

    const parents = commit.parents ?? [];
    if (parents.length === 0) {
      activeLanes[lane] = null;
    } else {
      const firstParent = parents[0];
      const existingFirstLane = activeLanes.findIndex((h, idx) => idx !== lane && h === firstParent);
      if (existingFirstLane !== -1) {
        outgoingEdges.push({
          fromLane: lane,
          toLane: existingFirstLane,
          colorIndex,
          isMerge: true,
        });
        activeLanes[lane] = null;
      } else {
        activeLanes[lane] = firstParent;
        outgoingEdges.push({
          fromLane: lane,
          toLane: lane,
          colorIndex,
          isMerge: false,
        });
      }

      for (let p = 1; p < parents.length; p++) {
        const mergeParent = parents[p];
        let mergeLane = activeLanes.indexOf(mergeParent);
        let mergeColor: number;
        if (mergeLane === -1) {
          mergeLane = activeLanes.indexOf(null);
          mergeColor = allocColor();
          if (mergeLane === -1) {
            mergeLane = activeLanes.length;
            activeLanes.push(mergeParent);
            laneColors.push(mergeColor);
          } else {
            activeLanes[mergeLane] = mergeParent;
            laneColors[mergeLane] = mergeColor;
          }
        } else {
          mergeColor = laneColors[mergeLane] ?? 0;
        }
        outgoingEdges.push({
          fromLane: lane,
          toLane: mergeLane,
          colorIndex: mergeColor,
          isMerge: true,
        });
      }
    }

    while (activeLanes.length > 0 && activeLanes[activeLanes.length - 1] === null) {
      activeLanes.pop();
      laneColors.pop();
    }

    const maxOutLane = outgoingEdges.reduce((m, e) => Math.max(m, e.fromLane, e.toLane), lane);
    const maxConvLane = convergingEdges.reduce((m, e) => Math.max(m, e.fromLane, e.toLane), lane);
    const maxInLane = straightIncomingLanes.reduce((m, e) => Math.max(m, e.lane), lane);
    const laneCount = Math.max(1, maxOutLane + 1, maxConvLane + 1, maxInLane + 1);

    rows.set(commit.hash, {
      hash: commit.hash,
      lane,
      colorIndex,
      laneCount,
      incomingLanes: straightIncomingLanes,
      convergingEdges,
      outgoingEdges,
    });
  }

  return rows;
}
