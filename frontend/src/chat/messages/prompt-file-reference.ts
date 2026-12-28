import { nativePromptKind } from "../visualizations/visualization-prompt-references";

export interface PromptPathReference {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  urlFragment?: string;
}

const longFileExtensions = new Set([
  "7zipx", "accdb", "asarpack", "asciidoc", "backup", "backupdb", "bundle", "ccproj", "cdrdao", "code-workspace",
  "config", "debugin", "deploy", "design", "docbook", "dockerfile", "dockerignore", "editorconfig", "eslintignore",
  "gitattributes", "gitignore", "gitkeep", "gradle", "graphqls", "ignore", "ipynb", "keychain", "keynote", "licensee",
  "lockfile", "markdown", "markup", "matlab", "mkdocs", "models", "module", "msstyle", "notebook", "npmignore",
  "output", "packageinfo", "parquet", "pickle", "plistx", "policy", "postcssrc", "prettierignore", "projectfile",
  "python", "readme", "review", "robots", "schema", "search", "series", "settingsjson", "shader", "sqlite", "sqlite3",
  "storyboard", "styles", "system", "target", "terraform", "update", "vertex", "webapp", "webdoc", "webpackrc",
  "widget", "workspace", "xcodeproj", "yarnlock",
]);

const windowsDrivePath = /^[A-Za-z]:[\\/]/;
const windowsUncPath = /^(?:\\\\[^\\]+\\[^\\]+|\/\/[^/]+\/[^/]+)/;
const absolutePath = (path: string) => path.startsWith("/") && !path.startsWith("//")
  || windowsDrivePath.test(path) || windowsUncPath.test(path);
const withoutDriveSlash = (path: string) => /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
const directoryPath = (path: string) => /[\\/]$/.test(path) && !path.startsWith("//")
  && !/^[a-z][a-z0-9+.-]*:\/\//i.test(path) && !/^www\./i.test(path) && !/^(mailto|tel):/i.test(path);
const hasPosition = (reference: PromptPathReference) => reference.line !== undefined || reference.column !== undefined
  || reference.endLine !== undefined || reference.endColumn !== undefined;

// soyF.n keeps both supported line syntaxes and HTML fragments intact.
function pathReference(value: string): PromptPathReference {
  const text = value.trim();
  const fragment = /^(.*?)#L(\d+)(?:C(\d+))?(?:-L(\d+)(?:C(\d+))?)?$/.exec(text);
  const hash = text.indexOf("#");
  if (fragment === null && hash !== -1 && /\.html?$/i.test(text.slice(0, hash))) {
    return { path: text.slice(0, hash), urlFragment: text.slice(hash + 1) };
  }
  // Markdown serializes an en dash in a file URL as %E2%80%93. Match the
  // separator here so encoded punctuation stays part of the filename.
  const position = /^(.*?):(\d+)(?::(\d+))?(?:(?:[-\u2013]|%E2%80%93)(\d+)(?::(\d+))?)?$/i.exec(text) ?? fragment;
  return position === null ? { path: text } : { path: position[1], line: Number.parseInt(position[2], 10),
    column: position[3] ? Number.parseInt(position[3], 10) : undefined,
    endLine: position[4] ? Number.parseInt(position[4], 10) : undefined,
    endColumn: position[5] ? Number.parseInt(position[5], 10) : undefined };
}

function filePath(value: string): string | null {
  const reference = pathReference(value);
  const path = reference.path.startsWith("sandbox:") ? reference.path.slice(8) : reference.path;
  if (absolutePath(path)) {
    try { return withoutDriveSlash(decodeURI(path.replace(/%23/gi, "#").replace(/%3F/gi, "?"))); }
    catch { return path; }
  }
  try {
    const url = new URL(path);
    if (url.protocol !== "file:") return null;
    const decoded = withoutDriveSlash(decodeURIComponent(url.pathname));
    return !url.host || url.host === "localhost" ? decoded : `//${url.host}${decoded}`;
  } catch { return null; }
}

function looksLikeFile(value: string): boolean {
  const reference = pathReference(value), path = reference.path;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) || /^www\./i.test(path) || /^(mailto|tel):/i.test(path)) return false;
  if (hasPosition(reference)) return true;
  if (!/(?:^|[\\/])[^\\/]+\.(?!\d+$)[^\\/.]+$/i.test(path)) return false;
  const separated = /[\\/]/.test(path), name = path.split(/[\\/]/).pop() ?? "";
  const extension = name.includes(".") ? name.split(".").pop() ?? "" : "";
  if (!extension || !separated && /[a-z]/.test(extension) && /[A-Z]/.test(extension.slice(1))) return false;
  return separated || extension.length <= 4 || longFileExtensions.has(extension.toLowerCase());
}

function decodedHref(href: string): string {
  try { return decodeURI(href.replace(/%25/gi, "%2525")); } catch { return href; }
}

function positionLabel(reference: PromptPathReference): string {
  const { line, column, endLine, endColumn } = reference, parts: string[] = [];
  if (line !== undefined) parts.push(endLine !== undefined && endLine !== line ? `lines ${line}-${endLine}` : `line ${line}`);
  else if (endLine !== undefined) parts.push(`line ${endLine}`);
  if (column !== undefined && endColumn !== undefined && endColumn !== column) parts.push(`columns ${column}-${endColumn}`);
  else if (column !== undefined) parts.push(`column ${column}`);
  else if (endColumn !== undefined) parts.push(`column ${endColumn}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

function displayPathKey(path: string): string {
  const unc = /^\\\\\?\\UNC\\(.*)$/i.exec(path);
  const drive = /^\\\\\?\\([a-zA-Z]:[\\/].*)$/.exec(path);
  return (unc ? `\\\\${unc[1]}` : drive ? drive[1] : path).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function sameDisplayPath(left: string, right: string): boolean {
  const a = displayPathKey(left), b = displayPathKey(right);
  if (a === b || a.length > 0 && b.endsWith(`/${a}`) || b.length > 0 && a.endsWith(`/${b}`)) return true;
  const aName = a.split("/").pop(), bName = b.split("/").pop();
  return Boolean(aName && bName && aName === bName && (a === aName || b === bName));
}

export function promptFileReference(href: string, label: string): {
  reference: PromptPathReference; label: string; tooltipText: string; isDirectory: boolean;
} | null {
  // App, skill and connected-resource mentions have their own real owners.
  if (nativePromptKind(href, label) !== "text") return null;
  const decoded = decodedHref(href);
  const candidate = /^file:/i.test(href) ? filePath(href) === null ? null : href
    : looksLikeFile(decoded) || absolutePath(pathReference(decoded).path) || directoryPath(decoded) ? decoded : filePath(decoded);
  if (candidate === null) return null;
  let reference = pathReference(candidate);
  const localPath = filePath(reference.path);
  if (localPath === null) {
    try {
      reference = pathReference(decodedHref(href));
      const decoration = reference.path.search(/[?#]/);
      const path = decoration === -1 ? reference.path : reference.path.slice(0, decoration);
      const suffix = decoration === -1 ? "" : reference.path.slice(decoration);
      reference.path = decodeURIComponent(path) + decodeURI(suffix);
    } catch { reference = pathReference(href); }
  }
  reference.path = localPath ?? reference.path;
  const driveNormalized = withoutDriveSlash(reference.path);
  if (windowsDrivePath.test(driveNormalized) || windowsUncPath.test(driveNormalized)) reference.path = driveNormalized.replaceAll("/", "\\");
  const suffix = (reference.urlFragment === undefined ? "" : `#${reference.urlFragment}`) + positionLabel(reference);
  const tooltipText = reference.path + suffix;
  const displayLabel = (reference.path.split(/[\\/]/).pop() ?? reference.path) + suffix;
  let resolvedLabel = label.trim();
  if (!resolvedLabel || resolvedLabel === candidate || resolvedLabel === tooltipText) resolvedLabel = displayLabel;
  else if (hasPosition(reference) && suffix) {
    const delimiter = resolvedLabel.match(/^`+/)?.[0];
    const alternatives = [resolvedLabel];
    if (delimiter && resolvedLabel.endsWith(delimiter) && resolvedLabel.at(-delimiter.length - 1) !== "`") {
      alternatives.push(resolvedLabel.slice(delimiter.length, -delimiter.length));
    }
    const pathLabel = alternatives.find(text => looksLikeFile(text) && sameDisplayPath(pathReference(text).path, reference.path));
    resolvedLabel = pathLabel ? pathReference(pathLabel).path + suffix : resolvedLabel.endsWith(suffix) ? resolvedLabel : resolvedLabel + suffix;
  }
  return { reference, label: resolvedLabel, tooltipText, isDirectory: directoryPath(reference.path) };
}
