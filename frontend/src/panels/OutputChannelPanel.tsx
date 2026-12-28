import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "../i18n";
import { Copy, ListEnd, Trash2 } from "../lib/icons";
import { SelectMenu } from "../components/SelectMenu";
import { pushToast } from "../overlays/ToastContainer";
import {
  clearOutputChannel,
  getOutputChannelCount,
  getOutputEntries,
  getOutputVersion,
  OUTPUT_CHANNELS,
  subscribeOutputChannels,
  type OutputChannelId,
  type OutputLogEntry,
} from "../lib/output-channels";

function formatOutputTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatEntryLine(entry: OutputLogEntry): string {
  return `[${formatOutputTimestamp(entry.timestamp)}] [${entry.level.toUpperCase()}] ${entry.message}`;
}

export function OutputChannelPanel() {
  const { t: tr } = useI18n();
  const [channel, setChannel] = useState<OutputChannelId>("LSP");
  const [filter, setFilter] = useState("");
  const [autoScroll, setAutoScroll] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);

  const version = useSyncExternalStore(subscribeOutputChannels, getOutputVersion, getOutputVersion);
  const entries = useMemo(() => {
    void version;
    return getOutputEntries(channel);
  }, [channel, version]);

  const counts = useMemo(() => {
    void version;
    return Object.fromEntries(
      OUTPUT_CHANNELS.map((id) => [id, getOutputChannelCount(id)]),
    ) as Record<OutputChannelId, number>;
  }, [version]);

  const visibleEntries = useMemo(() => {
    const query = filter.trim().toLowerCase();
    if (!query) return entries;
    return entries.filter((entry) =>
      entry.message.toLowerCase().includes(query) || entry.level.toLowerCase().includes(query),
    );
  }, [entries, filter]);

  useEffect(() => {
    if (!autoScroll || !listRef.current) return;
    listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [autoScroll, visibleEntries.length, channel]);

  const handleCopy = () => {
    if (!visibleEntries.length || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    const text = visibleEntries.map(formatEntryLine).join("\n");
    void navigator.clipboard.writeText(text).then(() => {
      pushToast(tr("已复制输出日志"), "info", 2000);
    }).catch(() => {});
  };

  return (
    <div className="mc-output-panel">
      <div className="mc-output-toolbar">
        <SelectMenu
          className="mc-output-select"
          popoverClassName="mc-editor-select-popover"
          ariaLabel={tr("选择输出通道")}
          value={channel}
          onValueChange={(value) => setChannel(value as OutputChannelId)}
        >
          {OUTPUT_CHANNELS.map((id) => (
            <option key={id} value={id}>
              {id} ({counts[id]})
            </option>
          ))}
        </SelectMenu>
        <input
          type="search"
          className="mc-output-filter"
          aria-label={tr("过滤输出")}
          placeholder={tr("过滤输出...")}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <button
          type="button"
          className="mc-icon-button mc-icon-button-compact mc-output-icon-action"
          aria-label={tr("自动滚动")}
          title={tr("自动滚动")}
          aria-pressed={autoScroll}
          onClick={() => setAutoScroll((value) => !value)}
        >
          <ListEnd size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mc-icon-button mc-icon-button-compact mc-output-icon-action"
          aria-label={tr("复制日志")}
          title={tr("复制日志")}
          disabled={visibleEntries.length === 0}
          onClick={handleCopy}
        >
          <Copy size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mc-icon-button mc-icon-button-compact mc-output-icon-action"
          aria-label={tr("清空当前输出")}
          title={tr("清空当前输出")}
          disabled={entries.length === 0}
          onClick={() => clearOutputChannel(channel)}
        >
          <Trash2 size={13} aria-hidden="true" />
        </button>
      </div>
      <div ref={listRef} className="mc-output-list" role="log" aria-live="off">
        {visibleEntries.length === 0 ? (
          <div className="mc-output-empty">{tr("当前通道暂无输出")}</div>
        ) : (
          visibleEntries.map((entry) => (
            <div key={entry.id} className="mc-output-row" data-level={entry.level}>
              <span className="mc-output-time">{formatOutputTimestamp(entry.timestamp)}</span>
              <span className="mc-output-level">[{entry.level.toUpperCase()}]</span>
              <span className="mc-output-msg">{entry.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
