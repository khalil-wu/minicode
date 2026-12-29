import { createElement, useId, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { SummaryRepositoryBranchIcon } from "../lib/thread-summary-source-icons";
import { SearchFolderOpen } from "../overlays/CommandPaletteIcons";
import { mountDialog } from "../overlays/DialogService";
import "./ForkFromTurnDialog.css";

export type ForkTurnTarget = "same" | "worktree";

interface ForkFromTurnDialogProps {
  isWorktree: boolean;
  isGitRepo: boolean;
  onResult: (choice: ForkTurnTarget | null) => void;
}

// 49173 rT uses jprb.f compact actions. Each choice submits directly.
function ForkOption({ icon, title, detail, onSelect }: {
  icon: ReactNode;
  title: string;
  detail: string;
  onSelect: () => void;
}) {
  return (
    <button type="button" className="mc-fork-option" onClick={onSelect}>
      <span className="mc-fork-option-icon" aria-hidden="true">{icon}</span>
      <span className="mc-fork-option-text">
        <span>{title}</span>
        <span className="mc-fork-option-detail">{detail}</span>
      </span>
    </button>
  );
}

export function ForkFromTurnDialog({ isWorktree, isGitRepo, onResult }: ForkFromTurnDialogProps) {
  const { formatMessage } = useI18n();
  const titleId = useId();
  const trapRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(() => onResult(null), true, trapRef);

  return (
    <div
      ref={trapRef}
      role="presentation"
      className="mc-dialog-backdrop mc-service-dialog-backdrop"
      onClick={(event) => { if (event.target === event.currentTarget) onResult(null); }}
    >
      <div role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="mc-dialog-panel mc-service-dialog-panel mc-fork-turn-dialog" tabIndex={-1}>
        <h2 id={titleId}>{formatMessage({ id: "localConversation.forkFromOlderTurnDialog.title" })}</h2>
        <div className="mc-fork-options">
          <ForkOption
            icon={<SearchFolderOpen size={16} />}
            title={isWorktree
              ? formatMessage({ id: "localConversation.forkFromOlderTurnDialog.local.label" })
              : formatMessage({ id: "localConversation.forkFromOlderTurnDialog.local.workspaceLabel" })}
            detail={formatMessage({ id: "localConversation.forkFromOlderTurnDialog.local.description" })}
            onSelect={() => onResult("same")}
          />
          {isGitRepo && (
            <ForkOption
              icon={<SummaryRepositoryBranchIcon size={16} />}
              title={formatMessage({ id: "localConversation.forkFromOlderTurnDialog.worktree.label" })}
              detail={formatMessage({ id: "localConversation.forkFromOlderTurnDialog.worktree.description" })}
              onSelect={() => onResult("worktree")}
            />
          )}
        </div>
      </div>
    </div>
  );
}

export function promptForkFromTurn(options: Omit<ForkFromTurnDialogProps, "onResult">): Promise<ForkTurnTarget | null> {
  return mountDialog<ForkTurnTarget | null>((finish) => createElement(ForkFromTurnDialog, {
    ...options,
    onResult: finish,
  }));
}
