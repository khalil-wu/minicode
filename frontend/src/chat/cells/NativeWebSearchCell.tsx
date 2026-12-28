import { useState } from "react";
import { useI18n } from "../../i18n";
import { Globe } from "../../lib/icons";
import { isToolCallExecuting, type ToolCallRecord } from "../../lib/tool-call-reducer";
import { ProcessShimmer } from "../../components/ProcessShimmer";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import { useProcessDisclosure } from "../../agent-loop/components/useProcessDisclosure";
import { openWebTarget } from "../open-web-target";
import { extractWebSearchSources, parseWebSearchAction } from "./activity-cell-helpers";
import "./NativeWebSearchCell.css";

const WITH_DETAIL = "{status, select, completed {<label>Searched the web</label> <detailText>for {detail}</detailText>} other {<label>Searching the web</label> <detailText>for {detail}</detailText>}}";
const WITHOUT_DETAIL = "{status, select, completed {Searched the web} other {Searching the web}}";

export const isNativeWebSearchRecord = (record: ToolCallRecord) => Boolean(record.webSearch)
  || ["web__run", "web.run"].includes(record.name.toLowerCase());

/** Original tt6P favicon URL, privacy attributes and globe-until-loaded state. */
function NativeWebFavicon({ href }: { href: string }) {
  const url = new URL(href);
  const src = `https://t0.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=${encodeURIComponent(url.origin)}&size=32&drop_404_icon=true`;
  const [loaded, setLoaded] = useState<string | null>(null);
  return <span className="native-web-favicon" aria-hidden="true">
    {loaded !== src && <Globe size={12} />}
    <img key={src} src={src} alt="" decoding="async" draggable={false} referrerPolicy="no-referrer"
      onLoad={() => setLoaded(src)} style={{ opacity: loaded === src ? 1 : 0 }} />
  </span>;
}

/** Original JCbx: source summary and structured-source disclosure only. */
export function NativeWebSearchCell({ record, conversationId }: { record: ToolCallRecord; conversationId?: string }) {
  const { formatRichMessage } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const disclosure = useProcessDisclosure(expanded);
  const sources = extractWebSearchSources([record]);
  const detail = parseWebSearchAction(record).target.trim();
  const completed = Boolean(record.webSearch) || !isToolCallExecuting(record);
  const summary = formatRichMessage({ id: detail ? "codex.webSearch.summary.withDetail" : "codex.webSearch.summary.withoutDetail",
    defaultMessage: detail ? WITH_DETAIL : WITHOUT_DETAIL }, { status: completed ? "completed" : "inProgress", detail,
    label: chunks => <span>{chunks}</span>, detailText: chunks => <span>{chunks}</span> });
  if (record.streamingAnnouncement || record.status === "pending") return null;
  const text = <ProcessShimmer active={!completed} className="process-line-summary native-web-search-summary">{summary}</ProcessShimmer>;
  return <div className="activity-cell native-web-search-cell" data-status={completed ? "done" : "running"} data-activity-kind="webSearch">
    <div className="activity-cell-line">
      {sources.length ? <button type="button" className="activity-cell-main-button" aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>
        <Globe size={16} className="activity-cell-tool-icon" aria-hidden="true" />{text}
        <span className="activity-cell-toggle"><ProcessDisclosureChevron expanded={expanded} /></span>
      </button> : <div className="native-web-search-line">{text}</div>}
    </div>
    {sources.length > 0 && disclosure.mounted && <div ref={disclosure.element} className="activity-cell-expanded"
      aria-hidden={!expanded} {...(!expanded ? { inert: "" } : {})}>
      <ul className="native-web-search-sources">
        {sources.map(source => <li key={source.url}>
          <a className="assistant-cell-source-chip" href={source.url} title={source.title}
            onClick={event => { event.preventDefault(); void openWebTarget(source.url, { conversationId }); }}>
            <NativeWebFavicon href={source.url} /><span className="native-web-source-title">{source.title}</span>
          </a>
        </li>)}
      </ul>
    </div>}
  </div>;
}
