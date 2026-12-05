import type { ReactElement } from "react";
import { CodeIcon, DocumentIcon, DocumentTextIcon, ImageView, Terminal } from "./codex-source-icons";

const IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic", "heif", "tif", "tiff",
]);

const SHELL_EXTENSIONS = new Set([
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "bat", "cmd",
]);

const TEXT_DOC_EXTENSIONS = new Set([
  "md", "mdx", "markdown", "txt", "rtf", "rst", "adoc", "log", "csv", "tsv", "pdf", "doc", "docx",
]);

const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "pyi", "rs", "go",
  "java", "kt", "kts", "scala", "c", "cc", "cpp", "cxx", "h", "hh", "hpp", "cs",
  "rb", "php", "swift", "m", "mm", "lua", "r", "dart", "zig", "ex", "exs", "erl",
  "html", "htm", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "sql", "graphql", "gql", "proto", "json", "jsonc", "json5", "yaml", "yml",
  "toml", "xml", "plist", "ini", "cfg", "conf", "env", "dockerfile", "makefile",
]);

function fileExtension(nameOrPath: string): string {
  const leaf = nameOrPath.replaceAll("\\", "/").split("/").filter(Boolean).pop()?.toLowerCase() ?? "";
  if (!leaf) return "";
  if (leaf === "dockerfile" || leaf.startsWith("dockerfile.")) return "dockerfile";
  if (leaf === "makefile" || leaf === "gnumakefile") return "makefile";
  if (leaf.startsWith(".env")) return "env";
  const dot = leaf.lastIndexOf(".");
  return dot > 0 ? leaf.slice(dot + 1) : "";
}

/**
 * Monochrome Codex filled-path file icon for chat chrome surfaces
 * (Diff file tree, AttachmentStrip, QueuedMessageList, @ mention menu, right-sidebar file tabs).
 * Keeps Code Mode's FileTree / editor Material file icons untouched.
 */
export function chatFileIcon(
  nameOrPath: string,
  options: { size?: number; className?: string } = {},
): ReactElement {
  const size = options.size ?? 16;
  const className = options.className ? `mc-chat-file-icon ${options.className}` : "mc-chat-file-icon";
  const ext = fileExtension(nameOrPath);
  const props = {
    size,
    className,
    "aria-hidden": true as const,
    "data-chat-file-icon": "codex-monochrome",
  };

  if (IMAGE_EXTENSIONS.has(ext)) return <ImageView {...props} />;
  if (SHELL_EXTENSIONS.has(ext)) return <Terminal {...props} />;
  if (TEXT_DOC_EXTENSIONS.has(ext)) return <DocumentTextIcon {...props} />;
  if (CODE_EXTENSIONS.has(ext)) return <CodeIcon {...props} />;
  return <DocumentIcon {...props} />;
}
