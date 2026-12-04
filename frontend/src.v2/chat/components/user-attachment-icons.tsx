import type { LucideProps } from "../../lib/icons";
import { Folder } from "../../lib/codex-source-icons";
import { createSourceIconFactory } from "../../lib/source-icon";
import artwork from "./user-attachment-artwork.json";
import inferredMimeKinds from "./user-attachment-mime-extensions.json";

const sourceIcon = createSourceIconFactory(artwork);
const icons = Object.fromEntries(Object.keys(artwork).map(key => [key, sourceIcon([key as keyof typeof artwork])])) as Record<keyof typeof artwork, ReturnType<typeof sourceIcon>>;

type FileIconKind = Exclude<keyof typeof artwork, "loading" | "download" | "zoomOut" | "zoomIn" | "previous" | "close"> | "folder";

// OGl1.re checks exact names, extensions, then the native MIME prefix table.
const specialNames: Readonly<Record<string, FileIconKind>> = { "skill.md": "skill" };
const extensions = Object.fromEntries([
  { key: "typescript", extensions: ["ts"] },
  { key: "react", extensions: ["tsx", "jsx"] },
  { key: "javascript", extensions: ["js", "mjs", "cjs", "hs"] },
  { key: "python", extensions: ["py"] },
  { key: "java", extensions: ["java"] },
  { key: "rust", extensions: ["rs"] },
  { key: "php", extensions: ["php"] },
  { key: "css", extensions: ["css", "scss", "less", "sass"] },
  { key: "cplusplus", extensions: ["cpp", "cxx", "cc", "c", "hpp", "hh", "h"] },
  { key: "code", extensions: ["rb", "go", "kt", "swift", "m", "mm", "cs", "sql"] },
  { key: "json", extensions: ["json", "jsonc"] },
  { key: "document", extensions: ["md", "mdx", "markdown", "mkd", "mdown"] },
  { key: "html", extensions: ["html", "htm"] },
  { key: "yaml", extensions: ["yaml", "yml"] },
  { key: "toml", extensions: ["toml"] },
  { key: "document", extensions: ["xml"] },
  { key: "spreadsheet", extensions: ["csv", "tsv", "xls", "xlsm", "xlsx"] },
  { key: "artifactDocument", extensions: ["doc", "docx"] },
  { key: "notebook", extensions: ["ipynb"] },
  { key: "presentation", extensions: ["ppt", "pptx"] },
  { key: "shell", extensions: ["sh", "bash", "zsh", "fish", "ps1"] },
  { key: "terminal", extensions: ["dockerfile"] },
  { key: "document", extensions: ["env", "dotenv", "gitignore", "lock"] },
  { key: "image", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico"] },
  { key: "build", extensions: ["build", "bazel", "bzl", "ninja", "gradle", "mk", "makefile"] },
  { key: "hashes", extensions: ["sha", "sha1", "sha256", "md5", "checksum", "sum"] },
  { key: "pdf", extensions: ["pdf"] },
  { key: "folder", extensions: ["zip", "gz", "tgz", "tar"] },
].flatMap(({ key, extensions }) => extensions.map(extension => [extension, key]))) as Readonly<Record<string, FileIconKind>>;

const mimePrefixes: readonly { prefix: string; key: FileIconKind }[] = [
  { prefix: "application/vnd.ms-powerpoint", key: "presentation" },
  { prefix: "application/vnd.openxmlformats-officedocument.presentationml.", key: "presentation" },
  { prefix: "image/", key: "image" },
  { prefix: "text/", key: "document" },
  { prefix: "application/pdf", key: "pdf" },
  { prefix: "application/zip", key: "folder" },
  { prefix: "application/gzip", key: "folder" },
];

export function userAttachmentIconKind(name?: string, mediaType?: string): FileIconKind {
  if (!name && !mediaType) return "file";
  let extension: string | null = null;
  if (name) {
    if (/[\\/]$/.test(name)) return "folder";
    const lower = name.toLowerCase();
    const separator = Math.max(lower.lastIndexOf("/"), lower.lastIndexOf("\\"));
    const base = separator >= 0 ? lower.slice(separator + 1) : lower;
    const special = specialNames[base];
    if (special) return special;
    const dot = base.lastIndexOf(".");
    extension = dot > 0 && dot < base.length - 1 ? base.slice(dot + 1) : dot === 0 && base.length > 1 ? base.slice(1) : dot === -1 ? base : null;
    const kind = extension ? extensions[extension] : undefined;
    if (kind) return kind;
  }
  if (mediaType !== undefined) return mimePrefixes.find(({ prefix }) => mediaType.startsWith(prefix))?.key ?? "file";
  return extension ? (inferredMimeKinds as Readonly<Record<string, FileIconKind>>)[extension] ?? "file" : "file";
}

export function userAttachmentFileIcon(name: string, props: LucideProps, mediaType?: string) {
  const kind = userAttachmentIconKind(name, mediaType);
  const Icon = kind === "folder" ? Folder : icons[kind];
  return <Icon {...props} aria-hidden="true" style={kind === "spreadsheet" ? { color: "#04B84C", ...props.style } : props.style} />;
}

export const UserAttachmentLoading = icons.loading;
export const UserImageDownload = icons.download;
export const UserImageZoomOut = icons.zoomOut;
export const UserImageZoomIn = icons.zoomIn;
export const UserImagePrevious = icons.previous;
export const UserImageNext = sourceIcon(["previous"], true, true);
export const UserImageClose = icons.close;
