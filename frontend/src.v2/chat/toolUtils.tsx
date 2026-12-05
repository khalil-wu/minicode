import {
  BookOpenText,
  Code2,
  FileSearch,
  FolderOpen,
  Globe,
  ListChecks,
  MonitorPlay,
  Search,
  Skills,
  Webhook,
} from "../lib/icons";
import { commandActivityIcon } from "../lib/command-activity-icon";
import { BrowserActivity, EditFiles } from "../lib/codex-source-icons";

export const ToolGlyph = ({
  kind,
  size = 15,
  className,
}: {
  kind?: string;
  size?: number;
  className?: string;
}) => {
  const normalized = (kind ?? "").trim().toLowerCase();
  const props = { size, className: ["mc-tool-glyph", className].filter(Boolean).join(" ") };
  if (normalized === "websearch" || normalized === "search") return <Search {...props} />;
  if (normalized === "web") return <Globe {...props} />;
  if (normalized === "browser") return <BrowserActivity {...props} />;
  if (normalized === "preview") return <MonitorPlay {...props} />;
  if (normalized === "commandexecution" || normalized === "command") return <svg width={size} height={size}
    viewBox={commandActivityIcon.viewBox} className={props.className} fill="currentColor" aria-hidden="true" data-source-icon="terminal-light-16">
    {commandActivityIcon.paths.map((path, index) => <path key={index} d={path.d}
      fillRule={"fill-rule" in path ? path["fill-rule"] : undefined} clipRule={"clip-rule" in path ? path["clip-rule"] : undefined} />)}
  </svg>;
  if (normalized === "filechange" || normalized === "edit") return <EditFiles {...props} aria-hidden="true" />;
  if (normalized === "fileread" || normalized === "file") return <BookOpenText {...props} />;
  if (normalized === "workspacelist") return <FolderOpen {...props} />;
  if (normalized === "workspacesearch") return <FileSearch {...props} />;
  if (normalized === "skill") return <Skills {...props} />;
  if (normalized === "hook" || normalized === "hook_response") return <Webhook {...props} />;
  if (normalized === "plan") return <ListChecks {...props} />;
  if (normalized === "code") return <Code2 {...props} />;
  return null;
};

export const summarizeArgs = (args?: Record<string, unknown> | null): { label: string; value: string }[] => {
  const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const preferred = ["command", "cmd", "path", "file_path", "target", "filename", "query", "pattern", "url", "cwd"];
  const rows: { label: string; value: string }[] = [];
  for (const key of preferred) {
    const value = safeArgs[key];
    if (typeof value === "string" && value.trim()) rows.push({ label: humanizeKey(key), value });
    else if (typeof value === "number" || typeof value === "boolean") rows.push({ label: humanizeKey(key), value: String(value) });
  }
  if (rows.length > 0) return rows.slice(0, 4);
  const fallback = Object.entries(safeArgs)
    .filter(([, value]) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    .slice(0, 4)
    .map(([key, value]) => ({ label: humanizeKey(key), value: String(value) }));
  return fallback.length > 0 ? fallback : [{ label: "request", value: "No concise parameters available" }];
};

export const humanizeKey = (key: string) => key.replace(/_/g, " ");

export function extractToolFilePath(args?: Record<string, unknown> | null): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const path = args.file_path ?? args.path ?? args.target ?? args.filename;
  return typeof path === "string" ? path : null;
}
