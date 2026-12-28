import { useState } from "react";
import { motion } from "motion/react";
import { Tip } from "../components/Tooltip";
import { RollingNumber } from "../components/RollingNumber";
import { useI18n, type Locale } from "../i18n";
import { hasBlockingComposerPrompt } from "../lib/pending-prompts";
import type { TurnDiffSummary } from "../lib/turn-diff";
import { useAppStore } from "../stores";
import { useTurnChanges } from "./useTurnChanges";

export function TurnChangeSummary() {
  const { summary, openReview, isTurnInProgress } = useTurnChanges();
  const hasBlockingRequest = useAppStore(hasBlockingComposerPrompt);
  const conversationId = useAppStore(state => state.conversationId);
  const turnId = useAppStore(state => state.conversationId ? state.turnDiffs[state.conversationId]?.turnId : undefined);
  const reducedMotion = useAppStore(state => state.reducedMotion);
  if (!summary || !isTurnInProgress || hasBlockingRequest) return null;
  return <TurnDiffCapsule key={`${conversationId}:${turnId}`} summary={summary} onOpen={openReview} reducedMotion={reducedMotion} />;
}

function TurnDiffCapsule({ summary, onOpen, reducedMotion }: {
  summary: TurnDiffSummary;
  onOpen: (path?: string) => void;
  reducedMotion: boolean;
}) {
  const { t: tr, locale } = useI18n();
  const [listOpen, setListOpen] = useState(false);
  const openReview = (path?: string) => {
    setListOpen(false);
    onOpen(path);
  };
  const fileCount = summary.files.length === 1 ? tr("1 个文件已更改")
    : tr("{count} 个文件已更改", { count: summary.files.length.toLocaleString(locale) });
  return (
    <div className="chat-turn-change-summary">
      <motion.div className="chat-turn-change-floating" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }}
        transition={{ duration: reducedMotion ? 0 : .15, ease: "easeOut" }}>
        <div className="chat-turn-change-layout">
          <motion.div className="chat-turn-change-size" layout={reducedMotion ? false : "size"}
            transition={{ duration: reducedMotion ? 0 : .2, ease: "easeOut" }}>
            <div className="chat-turn-change-surface">
              <motion.div className="chat-turn-change-content" initial={{ opacity: 0 }} animate={{ opacity: 1 }}
                transition={{ duration: reducedMotion ? 0 : .15, ease: "easeOut" }}>
                <Tip open={listOpen} onOpenChange={setListOpen} interactive side="top" align="center" sideOffset={4}
                  contentClassName="chat-turn-change-tooltip" contentLabel={tr("审阅本轮文件更改")}
                  content={<TurnDiffFiles files={summary.files} onOpen={openReview} locale={locale} />}>
                  <button type="button" onClick={() => openReview()} className="chat-turn-change-button" aria-label={tr("审阅本轮文件更改")}>
                    <span className="chat-turn-change-count">{fileCount}</span>
                    <span className="chat-turn-change-stats">
                      <RollingNumber className="chat-change-added" prefix="+" value={summary.additions} />
                      <RollingNumber className="chat-change-deleted" prefix="-" value={summary.deletions} />
                    </span>
                  </button>
                </Tip>
              </motion.div>
            </div>
          </motion.div>
        </div>
      </motion.div>
    </div>
  );
}

function TurnDiffFiles({ files, onOpen, locale }: { files: TurnDiffSummary["files"]; onOpen: (path: string) => void; locale: Locale }) {
  return <ul className="chat-turn-change-files" onMouseDown={event => event.preventDefault()}>
    {files.map(file => <li key={file.path}>
      <button type="button" onClick={() => onOpen(file.path)}>
        <span className="chat-turn-change-file-path">{file.path}</span>
        <span className="chat-turn-change-stats">
          <span className="chat-change-added">+{file.additions.toLocaleString(locale)}</span>
          <span className="chat-change-deleted">-{file.deletions.toLocaleString(locale)}</span>
        </span>
      </button>
    </li>)}
  </ul>;
}
