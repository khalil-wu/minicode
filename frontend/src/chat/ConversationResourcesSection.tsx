import { useState, type ReactNode } from "react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { useI18n } from "../i18n";
import { ResourceSectionChevron } from "../lib/conversation-resource-icons";
import { ThreadSummarySourceIcon } from "../lib/thread-summary-source-icons";
import { useAppStore } from "../stores";
import type { ConversationResourceItem } from "./conversation-sources";
import { ConversationResourceRow } from "./ConversationResourceRow";
import { ConversationOutputCreation } from "./ConversationOutputCreation";

function AnimatedResourceBody({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  return <motion.div className="mc-chat-context-resource-section-body" aria-hidden={!present || undefined}
    {...(!present ? { inert: "" } : {})}
    initial={{ height: 0, opacity: 0, marginTop: 0 }}
    animate={{ height: "auto", opacity: 1, marginTop: 2 }}
    exit={{ height: 0, opacity: 0, marginTop: 0 }}
    transition={{ duration: 0.3, ease: [0.19, 1, 0.22, 1] }}>
    {children}
  </motion.div>;
}

function ResourceSectionContent({ items, output, conversationId }: {
  items: ConversationResourceItem[]; output: boolean; conversationId: string | null;
}) {
  const { t: tr } = useI18n();
  const [visibleOutputs, setVisibleOutputs] = useState(6);
  const setRightStackTab = useAppStore(state => state.setRightStackTab);
  const nextRevealCount = Math.min(50, Math.max(0, items.length - visibleOutputs));
  const allOutputsVisible = items.length <= visibleOutputs;
  return <div className="mc-chat-context-section-content">
    <div className="mc-chat-context-resource-list" role="list" aria-label={output ? tr("输出内容") : tr("来源")}>
      {items.slice(0, output ? visibleOutputs : 3).map(item => <div role="listitem" key={item.id}>
        <ConversationResourceRow item={item} output={output} />
      </div>)}
    </div>
    {output && items.length > 6 && <button type="button" className="mc-chat-context-output-more"
      onClick={() => setVisibleOutputs(allOutputsVisible ? 6 : Math.min(items.length, visibleOutputs + 50))}>
      {allOutputsVisible ? tr("收起") : tr("再显示 {v0} 个", { v0: nextRevealCount })}
    </button>}
    {!output && conversationId && <button type="button" className="mc-chat-context-more" onClick={() => setRightStackTab(`sources:${conversationId}`)}>
      <span className="mc-chat-context-more-leading"><ThreadSummarySourceIcon icon="viewAll" /></span><span>{tr("查看全部")}</span>
    </button>}
  </div>;
}

export function ConversationResourcesSection({ section, items, conversationId, showEmpty = false }: {
  section: "outputs" | "sources"; items: ConversationResourceItem[]; conversationId: string | null; showEmpty?: boolean;
}) {
  const { t: tr, locale } = useI18n();
  const preferenceKey = `minicode.thread-summary-panel-section-expanded-${section}`;
  const [expanded, setExpanded] = useState(() => localStorage.getItem(preferenceKey) !== "false");
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const output = section === "outputs";
  if (items.length === 0 && !(!output && showEmpty)) return null;
  const toggle = () => setExpanded(value => { localStorage.setItem(preferenceKey, String(!value)); return !value; });
  const content = items.length === 0 ? (
    <div className="mc-chat-context-section-content">
      <button
        type="button"
        className="mc-chat-context-environment-row"
        onClick={() => window.dispatchEvent(new Event("composer:open-add-menu"))}
      >
        <ThreadSummarySourceIcon icon="add" />
        <span>{tr("附加文件或连接应用")}</span>
      </button>
    </div>
  ) : (
    <ResourceSectionContent key={conversationId} items={items} output={output} conversationId={conversationId} />
  );
  return <section className="mc-chat-context-card-section" data-expanded={expanded} aria-label={output ? tr("输出内容摘要") : tr("来源摘要")}>
    <header className="mc-chat-context-section-header">
      <button type="button" className="mc-chat-context-section-title" aria-expanded={expanded} onClick={toggle}>
        <span>{output ? tr("输出内容") : tr("来源")}</span>
        {!expanded && <span className="mc-chat-context-section-count"><span aria-hidden="true">·</span><span>{new Intl.NumberFormat(locale).format(items.length)}</span></span>}
        <ResourceSectionChevron size={14} className="mc-chat-context-source-disclosure" data-expanded={expanded} aria-hidden="true" />
      </button>
      {output ? <ConversationOutputCreation /> : <button type="button" className="mc-chat-context-source-add" aria-label={tr("添加来源")} title={tr("添加来源")}
        onClick={() => window.dispatchEvent(new Event("composer:open-add-menu"))}><ThreadSummarySourceIcon icon="add" /></button>}
    </header>
    {reducedMotion ? expanded && <div className="mc-chat-context-resource-section-body" style={{ marginTop: 2 }}>{content}</div>
      : <AnimatePresence initial={false}>{expanded && <AnimatedResourceBody key="content">{content}</AnimatedResourceBody>}</AnimatePresence>}
  </section>;
}
