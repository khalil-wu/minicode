import type { GitChangeFile, TurnDiffState } from "../stores/types";
import { countUnifiedDiffLines, parseDiffGitHeader, parseUnifiedDiffLines, unifiedDiffFilePaths } from "./unified-diff";
import type { ChatTurnState, DiffCellState } from "../chat/cells/cell-types";
import { diffFileChangeType } from "../chat/cells/diff-cell-labels";

export interface TurnDiffSummary {
  files: GitChangeFile[];
  additions: number;
  deletions: number;
}

const summaries = new WeakMap<TurnDiffState, TurnDiffSummary | null>();
type CommittedCells = ChatTurnState["committedCells"];
const committedCellsByDiff = new WeakMap<TurnDiffState, WeakMap<CommittedCells, CommittedCells>>();

export function summarizeTurnDiff(state: TurnDiffState | null | undefined): TurnDiffSummary | null {
  if (!state) return null;
  if (summaries.has(state)) return summaries.get(state)!;
  const summary = parseTurnDiff(state);
  summaries.set(state, summary);
  return summary;
}

function parseTurnDiff(state: TurnDiffState): TurnDiffSummary | null {
  if (state?.deferred && state.files?.length) return {
    files: state.files,
    additions: state.files.reduce((sum, file) => sum + file.additions, 0),
    deletions: state.files.reduce((sum, file) => sum + file.deletions, 0),
  };
  if (!state?.diff) return null;
  const chunks = state.diff.split(/(?=^diff --git )/m).filter((chunk) => chunk.startsWith("diff --git "));
  const files: GitChangeFile[] = [];

  for (const patch of chunks) {
    const header = patch.split(/\r?\n/, 1)[0] ?? "";
    const match = parseDiffGitHeader(header);
    if (!match) continue;
    const paths = unifiedDiffFilePaths(parseUnifiedDiffLines(patch));
    const oldPath = paths.oldPath || match.oldPath;
    const newPath = paths.newPath || match.newPath;
    const { plus: additions, minus: deletions } = countUnifiedDiffLines(patch);
    const isBinary = /^(?:Binary files |GIT binary patch)/m.test(patch);
    files.push({
      path: newPath === "/dev/null" ? oldPath : newPath,
      ...(oldPath !== newPath && oldPath !== "/dev/null" && newPath !== "/dev/null" ? { oldPath } : {}),
      patch,
      additions,
      deletions,
      isBinary,
    });
  }

  if (!files.length) return null;
  return {
    files,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

function projectTurnDiffCells(cells: CommittedCells, turnDiff: TurnDiffState): CommittedCells {
  // An exact empty diff retracts the preview. An unavailable aggregate retains
  // the tool receipts as history, without claiming they match current files.
  if (turnDiff.diff === null && !turnDiff.deferred) {
    if (!cells.some((cell) => cell.kind === "diff" && !cell.historical)) return cells;
    return cells.map((cell) => cell.kind === "diff" && !cell.historical ? { ...cell, historical: true } : cell);
  }
  const summary = summarizeTurnDiff(turnDiff);
  if (!summary) {
    const withoutFallback = cells.filter((cell) => cell.kind !== "diff");
    return withoutFallback.length === cells.length ? cells : withoutFallback;
  }
  const fallback = cells.find((cell): cell is DiffCellState => cell.kind === "diff");
  const authoritative: DiffCellState = {
    kind: "diff",
    id: `turn-diff-${turnDiff.turnId}`,
    status: "updated",
    source: turnDiff.source,
    truncated: turnDiff.truncated,
    ...(turnDiff.deferred && turnDiff.messageId ? { deferredDiff: {
      conversationId: turnDiff.threadId, messageId: turnDiff.messageId,
      turnId: turnDiff.turnId, revision: turnDiff.revision,
    } } : {}),
    files: summary.files.map((file) => ({
      path: file.path,
      oldPath: file.oldPath,
      patch: file.patch,
      additions: file.additions,
      deletions: file.deletions,
      changeType: file.oldPath && file.oldPath !== file.path ? "renamed"
        : diffFileChangeType(file),
      isLarge: file.additions + file.deletions > 200,
      isTruncated: turnDiff.truncated,
    })),
    summary: {
      added: summary.additions,
      deleted: summary.deletions,
      modifiedFiles: summary.files.length,
    },
    toolCallCount: fallback?.toolCallCount,
    collapsed: false,
    createdAt: fallback?.createdAt ?? turnDiff.updatedAt,
  };
  return [...cells.filter((cell) => cell.kind !== "diff"), authoritative];
}

export const applyAuthoritativeTurnDiff = (
  turns: ChatTurnState[],
  turnDiff: TurnDiffState | undefined,
): ChatTurnState[] => {
  if (!turnDiff?.turnId) return turns;
  const index = turns.findIndex((turn) => turn.turnId === turnDiff.turnId
    && (!turnDiff.messageId || turn.id === turnDiff.messageId));
  if (index < 0) return turns;
  const turn = turns[index];
  let projections = committedCellsByDiff.get(turnDiff);
  if (!projections) {
    projections = new WeakMap();
    committedCellsByDiff.set(turnDiff, projections);
  }
  let committedCells = projections.get(turn.committedCells);
  if (!committedCells) {
    committedCells = projectTurnDiffCells(turn.committedCells, turnDiff);
    projections.set(turn.committedCells, committedCells);
    // Message projection and the conversation overlay apply the same diff.
    // Its derived cells already represent that diff on the second application.
    projections.set(committedCells, committedCells);
  }
  if (committedCells === turn.committedCells) return turns;
  const next = turns.slice();
  next[index] = { ...turn, committedCells };
  return next;
};
