import { useMemo } from "react";
import { useI18n } from "../../../i18n";
import { ShieldAlert } from "../../../lib/icons";
import type { ToolCallRecord } from "../../../lib/tool-call-reducer";
import { safeJsonParse } from "../../../lib/safe-parse";
import { getRecordOutputText } from "../../cells/activityCellHelpers";

// The backend appends a "[sandbox] ..." paragraph to a failed sandboxed command
// so the model knows it can retry with escalated permissions. That text is
// model-facing guidance, not user output, so the renderer surfaces a compact badge.
function extractSandboxHint(text: string): { text: string; sandboxBlocked: boolean } {
  const marker = "[sandbox]";
  const idx = text.indexOf(marker);
  if (idx === -1) return { text, sandboxBlocked: false };
  const before = text.slice(0, idx);
  const after = text.slice(idx + marker.length);
  const breakIdx = after.indexOf("\n\n");
  const rest = breakIdx === -1 ? "" : after.slice(breakIdx + 2);
  return { text: `${before}${rest}`.trim(), sandboxBlocked: true };
}

export function parseCommandSummary(
  summary: string,
  recordStatus?: ToolCallRecord["status"],
): {
  output: string;
  stderr: string;
  exitCode: string | null;
  timedOut: boolean;
  sandboxBlocked: boolean;
  isStructured: boolean;
} {
  const trimmed = summary.trim();
  const statusTimedOut = recordStatus === "timeout";
  if (!trimmed) {
    return { output: "", stderr: "", exitCode: null, timedOut: statusTimedOut, sandboxBlocked: false, isStructured: false };
  }
  const parsed = safeJsonParse<Record<string, unknown> | null>(trimmed, null);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const stdout = parsed.stdout ?? parsed.output ?? parsed.result ?? parsed.summary;
    const stderr = parsed.stderr ?? parsed.error;
    const exit = parsed.exit_code ?? parsed.exitCode ?? parsed.code;
    const stdoutText = typeof stdout === "string" ? stdout : "";
    const stderrRaw = typeof stderr === "string" ? stderr : "";
    const stdoutSandbox = extractSandboxHint(stdoutText);
    const stderrSandbox = extractSandboxHint(stderrRaw);
    return {
      output: stdoutSandbox.text,
      stderr: stderrSandbox.text,
      exitCode: typeof exit === "number" || typeof exit === "string" ? String(exit) : null,
      timedOut: statusTimedOut || parsed.timed_out === true || parsed.timeout === true,
      sandboxBlocked: stdoutSandbox.sandboxBlocked || stderrSandbox.sandboxBlocked,
      isStructured: true,
    };
  }
  const exitMatch = /^Exit code:\s*(-?\d+)(?:\r?\n|$)/i.exec(trimmed);
  const body = exitMatch ? trimmed.slice(exitMatch[0].length).trim() : trimmed;
  const sandbox = extractSandboxHint(body);
  return {
    output: sandbox.text,
    stderr: "",
    exitCode: exitMatch ? exitMatch[1] : null,
    timedOut: statusTimedOut,
    sandboxBlocked: sandbox.sandboxBlocked,
    isStructured: false,
  };
}

const CommandResultView = ({
  command,
  summary,
  fallback,
  recordStatus,
}: {
  command: string | null;
  summary: string;
  fallback: string;
  recordStatus?: ToolCallRecord["status"];
}) => {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const parsed = useMemo(() => parseCommandSummary(summary, recordStatus), [summary, recordStatus]);
  const output = parsed.isStructured || parsed.sandboxBlocked || parsed.stderr
    ? parsed.output
    : (parsed.output || (!summary.trim() ? fallback : ""));
  return (
    <div className="grid gap-1.5">
      {command && (
        <div className="grid grid-cols-[12px_minmax(0,1fr)] gap-1.5 px-2 py-1.5 border border-[var(--border-subtle)] rounded bg-[var(--surface-soft)] text-[var(--text-secondary)] font-mono overflow-hidden">
          <span className="text-[var(--accent-primary)] font-bold">$</span>
          <span>{command}</span>
        </div>
      )}
      {output && (
        <pre className="m-0 px-2 py-[7px] max-h-[220px] overflow-auto border border-[var(--border-subtle)] rounded bg-[var(--surface-base)] text-[var(--text-secondary)] font-mono text-xs leading-normal whitespace-pre-wrap break-words">
          {output}
        </pre>
      )}
      {parsed.stderr && (
        <pre className="m-0 px-2 py-[7px] max-h-[220px] overflow-auto border border-[var(--border-subtle)] rounded bg-[var(--surface-base)] text-[var(--state-danger)] font-mono text-xs leading-normal whitespace-pre-wrap break-words">
          {parsed.stderr}
        </pre>
      )}
      {(parsed.exitCode || parsed.timedOut || parsed.sandboxBlocked) && (
        <div className="flex gap-2 items-center text-[var(--text-muted)] text-xs font-mono">
          {parsed.exitCode && <span>exit {parsed.exitCode}</span>}
          {parsed.timedOut && <span>{isEn ? "Timed out" : "超时"}</span>}
          {parsed.sandboxBlocked && (
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[color-mix(in_oklch,var(--state-warning)_40%,var(--border-subtle))] bg-[color-mix(in_oklch,var(--state-warning)_12%,var(--surface-base))] text-[var(--text-secondary)] font-sans"
              title={isEn
                ? "This command was blocked by the current sandbox policy. The agent may request escalated permissions and retry with your approval."
                : "此命令受到当前沙箱策略限制。Agent 可申请更高权限后重试，但需要你的批准。"}
            >
              <ShieldAlert size={14} />
              {isEn ? "Blocked by sandbox policy" : "沙箱策略已阻止"}
            </span>
          )}
        </div>
      )}
    </div>
  );
};

export const CommandToolRenderer = ({ record, resultSummary = "" }: {
  record: ToolCallRecord;
  resultSummary?: string;
}) => {
  const args = record.args && typeof record.args === "object" ? record.args : {};
  const rawCommand = args.command ?? args.cmd;
  return (
    <CommandResultView
      command={typeof rawCommand === "string" ? rawCommand : null}
      summary={resultSummary || getRecordOutputText(record)}
      fallback={resultSummary}
      recordStatus={record.status}
    />
  );
};
