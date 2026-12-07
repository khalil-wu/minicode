import { useMemo, useRef, useState } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { copyText } from "../lib/clipboard";
import { computeGitHistoryGraph, GIT_GRAPH_PALETTE } from "./gitHistoryGraph";

export interface ScmHistoryCommit {
  hash: string;
  short_hash: string;
  parents: string[];
  author: string;
  relative_date: string;
  subject: string;
  message?: string;
  refs: string[];
}
export function ScmHistoryPane({ commits, expanded, loading, error, hasMore, busy, isEn, onToggle, onLoadMore, onRefresh, onAction }: {
  commits: ScmHistoryCommit[]; expanded: boolean; loading: boolean; error: string; hasMore: boolean; busy: boolean; isEn: boolean;
  onToggle: () => void; onLoadMore: () => void; onRefresh: () => void; onAction: (action: "cherry_pick" | "reset", hash: string) => void;
}) {
  const graph = useMemo(() => computeGitHistoryGraph(commits), [commits]);
  const [selected, setSelected] = useState("");
  const [menu, setMenu] = useState<{ hash: string; x: number; y: number; anchor: HTMLElement } | null>(null);
  const menuCommit = menu && commits.find(item => item.hash === menu.hash);
  const commitMessage = menuCommit?.message;
  const list = useRef<HTMLDivElement>(null);
  return <section className="mc-scm-history" aria-label={isEn ? "Source Control Graph" : "源代码管理图"}>
    <div className="mc-scm-history-header">
      <button type="button" aria-expanded={expanded} onClick={onToggle}><span className="mc-scm-codicon" aria-hidden="true">{expanded ? "\ueab4" : "\ueab6"}</span>{isEn ? "Graph" : "图形"}</button>
      <button type="button" aria-label={isEn ? "Refresh Graph" : "刷新图形"} disabled={loading} onClick={onRefresh}><span className="mc-scm-codicon" aria-hidden="true">{"\uea89"}</span></button>
    </div>
    {expanded && <div ref={list} className="mc-scm-history-list" role="listbox" aria-label={isEn ? "Commits" : "提交"}>
      {commits.map((item, index) => {
        const row = graph.get(item.hash)!; const lane = 12; const x = (value: number) => value * lane + 8; const mid = 11;
        const color = (value: number) => GIT_GRAPH_PALETTE[value % GIT_GRAPH_PALETTE.length];
        return <div key={item.hash} role="option" aria-selected={selected === item.hash} tabIndex={selected ? selected === item.hash ? 0 : -1 : index === 0 ? 0 : -1}
          className="mc-scm-history-row" title={`${item.subject}\n${item.author} · ${item.relative_date}\n${item.hash}`}
          onClick={() => setSelected(item.hash)} onFocus={() => setSelected(item.hash)}
          onContextMenu={event => { event.preventDefault(); setSelected(item.hash); setMenu({ hash: item.hash, x: event.clientX, y: event.clientY, anchor: event.currentTarget }); }}
          onKeyDown={event => {
            if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) { event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); setMenu({ hash: item.hash, x: rect.left + 20, y: rect.bottom, anchor: event.currentTarget }); }
            const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? commits.length - 1 : -1;
            if (next >= 0 && next < commits.length) { event.preventDefault(); list.current?.querySelectorAll<HTMLElement>('[role="option"]')[next]?.focus(); }
          }}>
          <svg width={Math.max(16, row.laneCount * lane + 4)} height={22} viewBox={`0 0 ${Math.max(16, row.laneCount * lane + 4)} 22`} aria-hidden="true">
            {row.incomingLanes.map(edge => <line key={`in-${edge.lane}`} x1={x(edge.lane)} y1={0} x2={x(edge.lane)} y2={mid} stroke={color(edge.colorIndex)} strokeWidth={1.5} />)}
            {row.convergingEdges.map((edge, n) => <path key={`merge-${n}`} d={`M ${x(edge.fromLane)} 0 C ${x(edge.fromLane)} 8, ${x(edge.toLane)} 3, ${x(edge.toLane)} ${mid}`} fill="none" stroke={color(edge.colorIndex)} strokeWidth={1.5} />)}
            {row.outgoingEdges.map((edge, n) => <path key={`out-${n}`} d={`M ${x(edge.fromLane)} ${mid} C ${x(edge.fromLane)} 18, ${x(edge.toLane)} 13, ${x(edge.toLane)} 22`} fill="none" stroke={color(edge.colorIndex)} strokeWidth={1.5} />)}
            <circle cx={x(row.lane)} cy={mid} r={3.5} fill={color(row.colorIndex)} />
          </svg>
          <span className="mc-scm-history-subject">{item.subject}</span>
          {item.refs.map(ref => <span className="mc-scm-history-ref" key={ref}>{ref}</span>)}
          <span className="mc-scm-history-author">{item.author}</span>
        </div>;
      })}
      {loading && <p role="status">{isEn ? "Loading…" : "正在加载…"}</p>}
      {error && <p role="alert">{error}</p>}
      {hasMore && <button type="button" disabled={loading} onClick={onLoadMore}>{isEn ? "Load More" : "加载更多"}</button>}
    </div>}
    {menu && menuCommit && <ContextMenu position={menu} returnFocusTo={menu.anchor} onClose={() => setMenu(null)} items={[
      { label: isEn ? "Cherry Pick" : "挑选提交", disabled: busy, onClick: () => onAction("cherry_pick", menu.hash) },
      { label: isEn ? "Reset Current Branch to Commit…" : "将当前分支重置到提交…", disabled: busy, onClick: () => onAction("reset", menu.hash) },
      { label: "", separator: true },
      {
        id: "git.copyCommitId",
        label: isEn ? "Copy Commit Hash" : "复制提交哈希",
        onClick: () => { void copyText(menuCommit.hash, isEn ? "commit hash" : "提交哈希"); },
      },
      ...(typeof commitMessage === "string" ? [{
        id: "git.copyCommitMessage",
        label: isEn ? "Copy Commit Message" : "复制提交消息",
        onClick: () => { void copyText(commitMessage, isEn ? "commit message" : "提交消息"); },
      }] : []),
    ]} />}
  </section>;
}
