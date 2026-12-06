import type { Translate } from "../i18n";
import type { TerminalSessionInfo } from "../stores/types";

const titleText = (value: string): string => value.replace(/[\u0000-\u001F\u007F]/g, "").trim();
const directoryName = (path: string): string => path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;

export function terminalShellTitle(rawTitle: string | undefined, cwd: string): string | null {
  const title = titleText(rawTitle ?? "");
  if (!title) return null;
  const directory = titleText(cwd);
  if (!directory) return title;
  const name = directoryName(directory);
  if (title === directory || title === name) return null;
  for (const separator of [": ", " — ", " - ", " | "]) {
    for (const prefix of [directory, name]) {
      const start = `${prefix}${separator}`;
      if (title.startsWith(start)) return title.slice(start.length).trim();
    }
  }
  return title;
}

export function terminalSessionLabel(tr: Translate, session: TerminalSessionInfo, index: number, sessionCount: number): string {
  if (session.sessionKind === "task" && session.taskLabel?.trim()) {
    return `${tr("任务")}: ${session.taskLabel.trim()}`;
  }
  const title = terminalShellTitle(session.rawShellTitle, session.cwd);
  if (title) return title;
  const cwd = session.cwd.trim();
  if (!cwd) return `${tr("终端")} ${index + 1}`;
  const name = directoryName(cwd);
  return sessionCount > 1 ? `${name} ${index + 1}` : name;
}
