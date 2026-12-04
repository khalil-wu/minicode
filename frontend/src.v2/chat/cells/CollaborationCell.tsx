import { memo, useEffect, useMemo, useState } from "react";
import { MessageCircle } from "../../lib/icons";
import { useShallow } from "zustand/react/shallow";
import { AgentAvatar } from "../../components/AgentAvatar";
import { agentsForReferences, projectAgentViews } from "../../lib/agent-view-model";
import { collaborationAgentDisplayName } from "./collaborationAgentDisplayName";
import type { CollaborationCellState } from "./cellTypes";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { useAppStore } from "../../stores";
import "./cells.css";
import "./CollaborationCell.css";

export const CollaborationCell = memo(function CollaborationCell({
  cell,
  conversationId,
  isTranscriptMode = false,
}: {
  cell: CollaborationCellState;
  conversationId?: string;
  isTranscriptMode?: boolean;
}) {
  const agentIds = useMemo(() => [...new Set(cell.entries.map((entry) => entry.agentId))], [cell.entries]);
  const agents = useAppStore(useShallow((state) => {
    const source = conversationId
      ? conversationId === state.conversationId ? state.subagents : state.conversationAgentStates[conversationId]?.subagents
      : undefined;
    return source ? agentsForReferences(source, agentIds) : [];
  }));
  const activeConversationId = useAppStore((state) => state.conversationId);
  const searchActive = useTranscriptSearch();
  const [manualErrorOpen, setManualErrorOpen] = useState(false);
  const [searchErrorOverride, setSearchErrorOverride] = useState<boolean | null>(null);
  useEffect(() => {
    if (!searchActive) setSearchErrorOverride(null);
  }, [searchActive]);
  const errorOpen = searchActive ? (searchErrorOverride ?? true) : manualErrorOpen;
  const views = useMemo(() => projectAgentViews(agents), [agents]);
  const agentFor = (id: string) => {
    const exact = views.find((agent) => agent.id === id || agent.identityKey === id);
    if (exact) return exact;
    const named = views.filter((agent) => agent.teammateName === id);
    return named.length === 1 ? named[0] : undefined;
  };
  const agentNames = new Map(agentIds.map((id) => {
    const entry = cell.entries.find((candidate) => candidate.agentId === id)!;
    return [id, collaborationAgentDisplayName(entry, agentFor(id)?.title)] as const;
  }));
  const openAgent = (id: string, displayName?: string) => {
    const store = useAppStore.getState();
    store.setFocusedSubagentId(id, displayName);
    store.setRightStackTab("subagents");
  };

  if (cell.action !== "completed") {
    const parentMessage = isTranscriptMode && cell.action === "sent_message"
      && cell.entries.some((entry) => entry.agentId === "parent");
    const recipients = cell.entries.filter((entry, index, entries) => entry.agentId.trim()
      && !["parent", "*", "all"].includes(entry.agentId)
      && (agentFor(entry.agentId) || entry.agentStatus
        || (cell.status === "success" && cell.action !== "delegated" && entry.agentRecipientConfirmed))
      && entries.findIndex((candidate) => candidate.agentId === entry.agentId) === index);
    return <div className="collaboration-cell collaboration-delegated" data-action={cell.action} data-status={cell.status}>
      {parentMessage && <div className="collaboration-parent-message" data-status={cell.status}>
        <MessageCircle size={16} aria-hidden="true" />
        <span>{cell.status === "running" ? "正在向父代理发送消息" : cell.status === "success" ? "已向父代理发送消息" : "向父代理发送消息"}</span>
      </div>}
      {recipients.map((entry) => {
        const agent = agentFor(entry.agentId);
        const label = agentNames.get(entry.agentId);
        const canOpen = conversationId === activeConversationId;
        const startedAt = entry.agentStartedAt ?? agent?.startedAt;
        const hasStarted = cell.action === "delegated" && (entry.agentStartedAt !== undefined
          ? entry.agentStartedAt > 0
          : cell.status === "success" && startedAt !== undefined && startedAt > 0);
        const open = () => {
          if (!agent && entry.agentStatus) useAppStore.getState().addSubagent({ id: entry.agentId, role: "subagent", status: entry.agentStatus,
            displayName: label, agentPath: entry.agentIdentity }, conversationId);
          openAgent(agent?.id ?? entry.agentId, label);
        };
        return <div key={entry.agentId} className="collaboration-delegated-row"
          data-agent-status={agent?.effectiveStatus || entry.agentStatus} data-started={hasStarted}>
          <span className="collaboration-delegated-avatar">
            <AgentAvatar identityKey={agent?.avatarSeed ?? entry.agentId} size="small" showStatus={false} />
          </span>
          <span className="collaboration-delegated-label">
            {canOpen ? <span className="collaboration-delegated-name" role="button" tabIndex={0}
              aria-label={`打开子智能体：${label}`} title={`查看 ${label} 的工作记录${agent ? ` · ${agent.statusLabel}` : ""}`}
              onClick={open} onKeyDown={event => {
                if (event.key === "Enter" || event.key === " ") event.preventDefault();
                if (event.key === "Enter") open();
              }} onKeyUp={event => {
                if (event.key === " ") { event.preventDefault(); open(); }
              }}>{label}</span> : <span className="collaboration-delegated-name">{label}</span>}
            {hasStarted && <span className="collaboration-delegated-start">开始工作</span>}
          </span>
        </div>;
      })}
      {cell.error && <details className="collaboration-delegated-error" open={errorOpen}>
        <summary
          onClick={(event) => {
            event.preventDefault();
            if (searchActive) setSearchErrorOverride(!errorOpen);
            else setManualErrorOpen((open) => !open);
          }}
        >
          {cell.action === "delegated" ? "启动子智能体" : cell.action === "sent_message" ? "发送消息" : "停止子智能体"}
        </summary>
        <div role="alert">{cell.error}</div>
      </details>}
    </div>;
  }

  if (cell.action === "completed") {
    const statusLabel = cell.status === "failed" ? "失败" : cell.status === "partial" ? "部分完成" : cell.status === "cancelled" ? "已停止" : "已完成";
    return <div className="collaboration-completion" data-status={cell.status}>
      {cell.entries.map((entry) => {
        const agent = agentFor(entry.agentId);
        const label = agentNames.get(entry.agentId);
        const content = <><AgentAvatar identityKey={agent?.avatarSeed ?? entry.agentId} size="small" showStatus={false} />
          <span className="collaboration-completion-label">{label} {statusLabel}</span></>;
        const canOpen = entry.agentId.trim() && (agent || entry.agentStatus) && conversationId === activeConversationId;
        return canOpen
          ? <button key={entry.agentId} type="button" className="collaboration-completion-row" aria-label={`打开子智能体：${label}`}
            aria-controls="right-panel-drawer" title={`查看 ${label} 的工作记录`} onClick={() => {
              if (!agent && entry.agentStatus) useAppStore.getState().addSubagent({ id: entry.agentId, role: "subagent", status: entry.agentStatus,
                displayName: label, agentPath: entry.agentIdentity }, conversationId);
              openAgent(agent?.id ?? entry.agentId, label);
            }}>{content}</button>
          : <div key={entry.agentId} className="collaboration-completion-row">{content}</div>;
      })}
    </div>;
  }

});
