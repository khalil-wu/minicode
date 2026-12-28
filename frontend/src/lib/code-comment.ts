import { isAbsoluteWorkspacePath, normalizeWorkspacePath } from "./workspace-path";

export interface CodeReviewComment {
  file: string;
  title: string;
  body: string;
  start: number;
  end: number;
  priority?: number;
}

const directiveLine = /^\s*:{1,3}code-comment(?:\[[^\]\r\n]*\])?\{(.*)\}\s*$/;
const attribute = /([A-Za-z][\w-]*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s}]+))/g;
const numberAttribute = (value: string | undefined): number | undefined => value?.trim() && Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : undefined;

function commentPath(file: string, workspaceRoot: string): string {
  const path = normalizeWorkspacePath(file);
  const root = normalizeWorkspacePath(workspaceRoot).replace(/\/$/, "");
  const windows = /^[A-Za-z]:/.test(root) || root.startsWith("//");
  const comparedPath = windows ? path.toLowerCase() : path;
  const comparedRoot = windows ? root.toLowerCase() : root;
  if (root && comparedPath.startsWith(`${comparedRoot}/`)) return path.slice(root.length + 1);
  if (!root) return path;
  const folder = `${comparedRoot.split("/").at(-1)}/`;
  if (!folder || folder === "/") return path;
  if (comparedPath.startsWith(folder)) {
    return path.slice(folder.length);
  }
  if (isAbsoluteWorkspacePath(path)) {
    const index = comparedPath.indexOf(`/${folder}`);
    if (index >= 0) return path.slice(index + folder.length + 1);
  }
  return path;
}

/** CommonMark fenced code block step: backtick info strings forbid backticks; closing fences forbid trailing non-whitespace. */
function stepCodeFence(line: string, fence: string | undefined): { nextFence: string | undefined; isFenceLine: boolean } {
  if (fence) {
    const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (closeMatch && closeMatch[1][0] === fence[0] && closeMatch[1].length >= fence.length) {
      return { nextFence: undefined, isFenceLine: true };
    }
    return { nextFence: fence, isFenceLine: false };
  }
  const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!openMatch) return { nextFence: undefined, isFenceLine: false };
  const marker = openMatch[1];
  const info = openMatch[2];
  if (marker[0] === "`" && info.includes("`")) {
    return { nextFence: undefined, isFenceLine: false };
  }
  return { nextFence: marker, isFenceLine: true };
}

/** Line-start directives with required text; the end line defaults to the start line. */
export function parseCodeComments(markdown: string, workspaceRoot: string): CodeReviewComment[] {
  const comments: CodeReviewComment[] = [];
  let fence: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    // A directive quoted inside a code fence stays literal text in the rendered
    // message, so it is not a finding either.
    const stepped = stepCodeFence(line, fence);
    fence = stepped.nextFence;
    if (stepped.isFenceLine || fence) continue;
    const directive = directiveLine.exec(line);
    if (!directive) continue;
    const attrs: Record<string, string> = {};
    for (const match of directive[1].matchAll(attribute)) attrs[match[1]] = (match[2] ?? match[3] ?? match[4]).replace(/\\(["'\\])/g, "$1").trim();
    if (!attrs.title || !attrs.body || !attrs.file) continue;
    const priority = numberAttribute(attrs.priority);
    const title = priority !== undefined && !/^(?:<sub>\s*)*\[p\d\]/i.test(attrs.title) ? `[P${priority}] ${attrs.title}` : attrs.title;
    const start = Math.max(1, numberAttribute(attrs.start) ?? 1);
    comments.push({ file: commentPath(attrs.file, workspaceRoot), title, body: attrs.body, start,
      end: Math.max(start, numberAttribute(attrs.end) ?? start), ...(priority === undefined ? {} : { priority }) });
  }
  return comments;
}

/** Directive render handlers return null; original markdown stays in the transcript. */
export function withoutCodeCommentDirectives(markdown: string): string {
  if (!markdown.includes(":code-comment")) return markdown;
  let fence: string | undefined;
  return markdown.split(/(?<=\n)/).filter(raw => {
    const line = raw.replace(/\r?\n$/, "");
    const stepped = stepCodeFence(line, fence);
    fence = stepped.nextFence;
    if (stepped.isFenceLine) return true;
    return Boolean(fence) || !directiveLine.test(line);
  }).join("");
}
