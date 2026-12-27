import { Children, isValidElement, memo, useState, useCallback, useEffect, useId, useMemo, useRef, createContext, useContext, useDeferredValue } from "react";
import { createPortal, flushSync } from "react-dom";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import { fromMarkdown } from "mdast-util-from-markdown";
import { decodeString } from "micromark-util-decode-string";
import { factorySpace } from "micromark-factory-space";
import type { Code, Construct, Event, Point, State, TokenizeContext } from "micromark-util-types";
import type {} from "micromark-extension-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import type { Root as MarkdownRoot } from "mdast";
import type { ElementContent as MarkdownHtmlContent } from "hast";
import { unified, type Processor } from "unified";
import { Lexer, Marked, Tokenizer as MarkedTokenizer, marked, type Links, type Token as MarkedToken, type Tokens } from "marked";
import { formatHex, formatRgb } from "culori";
import { StreamingMarkdownPartition, type MarkdownPart } from "./streamingMarkdown";
import {
  OrdinaryVisualizationElement,
  OrdinaryVisualizationScope,
  prepareOrdinaryVisualizationMarkdown,
  remarkOrdinaryVisualizations,
  sourceOffsets,
  type OrdinaryVisualizationRenderer,
  type PreparedVisualizationMarkdown,
} from "../visualizations/ordinary-visualization-markdown";
import { getCodeBlockStyle, useMarkdownCodeBlockWordWrap, codeBlockLanguageLabel } from "./code-block-presentation";
import { promptFileReference, type PromptPathReference } from "./prompt-file-reference";
import { CodeBlockContent } from "./CodeBlockContent";
import { CreatedThreadCard } from "./CreatedThreadCard";
import { MarkdownAudio, MarkdownVideo } from "./MarkdownAudio";
import CodeThemeHighlighter from "./CodeThemeHighlighter";
import { useMeasuredMarkdownBlock } from "./useMeasuredMarkdownBlock";
import rehypeKatex from "rehype-katex";
import katex from "katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkDirective from "remark-directive";
import "katex/dist/katex.min.css";
import "../cells/cells.css";
import { fileIcon } from "../../lib/file-icons";
import { isTextMediaType, mediaTypeForPath } from "../../lib/media-types";
import { userAttachmentFileIcon } from "../components/user-attachment-icons";
import { createSourceIconFactory } from "../../lib/source-icon";
import { useAppStore } from "../../stores";
import { programmaticScrollBehavior } from "../../stores/shared-helpers";
import type { Citation } from "../../stores/types";
import { pushToast } from "../../overlays/ToastContainer";
import { isPreviewableHttpUrl } from "../openWebInBrowser";
import { openWebTarget } from "../openWebTarget";
import { openArtifactPreview, openLocalFilePreview, openWorkspaceFileLink, openWorkspaceFilePreview } from "../openAttachmentPreview";
import { artifactIdFromReference, artifactResourceUrl } from "../../lib/artifact-resource";
import { getWebSocket } from "../../hooks/useWebSocket";
import { removeCitationMarkers } from "./citationText";
import { WebsiteLink } from "./WebsiteLink";
import { apiBase, authHeaders, fetchWithTimeout, workspaceRawResourceUrlWithToken } from "../../protocol/api";
import { workspaceRequestOwner } from "../../protocol/workspace-owner";
import { workspaceRequestPath } from "../../protocol/workspace-request-path";
import { conversationBrowserRawUrl, fetchConversationBrowserOriginal } from "../../protocol/conversation-browser";
import { fileWorkspaceOwner, readFileWorkspaceOriginal, workspaceFileAbsolutePath } from "../../protocol/file-workspace";
import type { WorkspaceFileOwner } from "../../stores/types";
import { desktop, isDesktop, openPath, revealPath, runtime, type DesktopPreferenceTargets, type FileOpenTargetId } from "../../desktop/runtime";
import { FileOpenTargetIcon } from "../../components/FileOpenTargetIcon";
import { useContextMenu } from "../../components/useContextMenu";
import { ContextMenu, type ContextMenuItem } from "../../components/ContextMenu";
import { ChevronRightCompact, MoreHorizontal } from "../../lib/codex-source-icons";
import { saveBlobFile } from "../../lib/save-blob";
import { copyText } from "../../lib/clipboard";
import { openPreferredFile, openPreferredWebLink } from "../../lib/open-preferred-target";
import { resolveWebLinkClickDisposition } from "../../lib/shortcut-navigation";
import { useI18n } from "../../i18n";
import { copyContent } from "../../lib/clipboard";
import { readMarkdownClipboard } from "../../lib/markdown-clipboard";
import { ResourceCodeIcon, ResourceCopyIcon, ResourceCopiedIcon } from "../../lib/conversation-resource-icons";
import { DisableWordWrap } from "../../lib/file-viewer-source-icons";
import { VisualizationExpandIcon } from "../visualizations/VisualizationSourceIcons";
import { resolveOrdinaryVisualizationAppearance } from "../visualizations/visualization-appearance-owner";
import { nativeVisualizationStyleVariables } from "../visualizations/visualization-theme";
import { nativeVisualizationSeries } from "../visualizations/native/visualization-series.js";
import { ImageViewCloseIcon, ImageViewDownloadIcon, ImageViewMinusIcon, ImageViewPlusIcon } from "../../components/image-preview/image-view-dialog-icons";
import { useImageViewWindowLayout } from "../../components/image-preview/image-view-dialog-window";
import { computeFitZoomPercent, computeZoomRamp, pinchPoints, wheelZoomPoint, type ImageDimensions } from "../../components/image-preview/image-preview-zoom-core";
import { registerImagePreviewZoomHandler, retainImagePreviewContext, type ImagePreviewZoomCommand } from "../../lib/image-preview-zoom";
import { ImageViewDialog } from "../../components/image-preview/ImageViewDialog";
import { FocusTrapParentContext, useFocusTrap, useEscapeKey } from "../../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../../hooks/useWorkbenchFocusGuard";
import { Tip } from "../../components/Tooltip";
import "../../components/image-preview/image-view-dialog.css";
import { withoutCodeCommentDirectives } from "../../lib/code-comment";
import { focusQuotedSourceAnchor } from "../selectionQuoteStore";
import {
  isWindowsLikeWorkspacePath,
  normalizeWorkspacePath,
  workspacePathWithin,
  workspacePathsEqual,
  workspaceFilePathComparisonKey,
} from "../../lib/workspace-path";
import {
  applySmartPunctuation,
  assignMarkdownHeadingSlug,
  createMarkdownHeadingIdAssigner,
  decodeMarkdownFragment,
  markdownHeadingSlug,
  preprocessMarkdownHtmlDetails,
} from "../../lib/markdown";

interface Props {
  content: string;
  isStreaming?: boolean;
  citations?: Citation[];
  workspaceRoot?: string;
  /** Directory of the rendered document; relative links resolve against it. */
  documentDirectory?: string;
  fileOwner?: WorkspaceFileOwner;
  conversationId?: string;
  turnId?: string;
  sourceThreadId?: string;
  /** A renderer is supplied only after its real service capability is available. */
  renderInlineVisualizations?: OrdinaryVisualizationRenderer;
  allowVisualizationInteractions?: boolean;
  knownFilePaths?: string[];
  openFileLinksInSidePanel?: boolean;
  allowWideBlocks?: boolean;
  allowPlayableMedia?: boolean;
  allowBracketMath?: boolean;
  serializedParagraphs?: boolean;
  direction?: "auto" | "ltr" | "rtl";
}

type MarkdownNode = {
  type?: string;
  value?: string;
  lang?: string | null;
  alt?: string | null;
  checked?: boolean | null;
  depth?: number;
  url?: string;
  identifier?: string;
  label?: string | null;
  referenceType?: string;
  name?: string;
  attributes?: Record<string, string | null | undefined> | null;
  children?: MarkdownNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown>; hChildren?: MarkdownHtmlContent[] };
  position?: { start: { offset?: number; line?: number; column?: number }; end: { offset?: number; line?: number; column?: number } };
};

type MarkdownHtmlNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: MarkdownHtmlNode[];
  position?: MarkdownNode["position"];
  data?: { markdownTableSource?: string };
};

type ResolvedTheme = "light" | "dark";
type MarkdownComponents = NonNullable<React.ComponentProps<typeof ReactMarkdown>["components"]>;
type MarkdownRemarkPlugins = NonNullable<React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>;
type MarkdownRehypePlugins = NonNullable<React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"]>;
type MarkdownNodePosition = { position?: { start: { line: number }; end: { line: number } } };
type MarkdownCodeProps = React.HTMLAttributes<HTMLElement> & {
  node?: MarkdownNodePosition;
  "data-code-fence-open"?: boolean;
  "data-code-block"?: boolean;
};
type MarkdownElementProps<T> = T & { node?: unknown };
type MarkdownPositionedProps<T> = T & { node?: MarkdownNodePosition };
type EditorTarget = PromptPathReference;
type FileTarget = PromptPathReference;
type FolderTarget = { path: string };

const fallbackStrongPattern = /\*\*([^*\r\n]+?)\*\*/g;

const splitFallbackStrongText = (value: string, source: string): MarkdownNode[] | null => {
  fallbackStrongPattern.lastIndex = 0;
  const parts: MarkdownNode[] = [];
  let lastIndex = 0;
  let sourceIndex = 0;
  let match: RegExpExecArray | null;

  const isEscaped = (offset: number): boolean => {
    let backslashes = 0;
    while (offset > 0 && source[--offset] === "\\") backslashes += 1;
    return backslashes % 2 === 1;
  };
  const decodedLength = (text: string): number => decodeString(text).length;

  // Match literal delimiters in the source, then map only their ranges through
  // the Markdown parser's escape/entity decoder into the accepted text node.
  while ((match = fallbackStrongPattern.exec(source)) !== null) {
    const sourceEnd = match.index + match[0].length;
    if (isEscaped(match.index) || isEscaped(sourceEnd - 2)) continue;
    const start = lastIndex + decodedLength(source.slice(sourceIndex, match.index));
    const end = start + decodedLength(match[0]);
    if (start > lastIndex) {
      parts.push({ type: "text", value: value.slice(lastIndex, start) });
    }
    parts.push({
      type: "strong",
      children: [{ type: "text", value: value.slice(start + 2, end - 2) }],
    });
    lastIndex = end;
    sourceIndex = sourceEnd;
  }

  if (parts.length === 0) return null;
  if (lastIndex < value.length) {
    parts.push({ type: "text", value: value.slice(lastIndex) });
  }
  return parts;
};

const normalizeFallbackStrongMarkers = () => (tree: MarkdownNode, file: { toString(): string }) => {
  const source = file.toString();
  const visit = (node: MarkdownNode): void => {
    const children = node.children;
    if (!children) return;

    const nextChildren: MarkdownNode[] = [];
    for (const child of children) {
      if (child.type === "text" && child.value?.includes("**")) {
        const split = splitFallbackStrongText(child.value,
          source.slice(child.position!.start.offset!, child.position!.end.offset!));
        if (split) {
          nextChildren.push(...split);
          continue;
        }
      }
      visit(child);
      nextChildren.push(child);
    }
    node.children = nextChildren;
  };

  visit(tree);
};

// nR4O.V emits only github-details. Keep other colon syntax literal rather
// than turning unrelated Markdown extensions into new controls.
const normalizeMarkdownDetails = () => (tree: MarkdownNode, file: { toString(): string }) => {
  const source = file.toString();
  const visit = (node: MarkdownNode): void => {
    if (!node.children) return;
    node.children = node.children.map(child => {
      if (child.type === "containerDirective" && child.name === "github-details"
        && typeof child.attributes?.summary === "string" && child.attributes.summary.trim()) {
        child.data = {
          hName: "details",
          hProperties: { "data-md-summary": child.attributes.summary, open: child.attributes.open === "true" },
        };
      } else if (child.type === "textDirective" && child.name === "codex-annotation") {
        const annotationIndex = String(child.attributes?.index ?? "").trim() || "•";
        const annotationId = String(child.attributes?.id ?? "").trim();
        child.data = {
          hName: "span",
          hProperties: {
            "data-codex-annotation-id": annotationId,
            "data-codex-annotation-index": annotationIndex,
          },
        };
        child.children = [{ type: "text", value: annotationIndex }];
      } else if (
        (child.type === "leafDirective" || child.type === "textDirective")
        && child.name === "created-thread"
      ) {
        const threadId = String(child.attributes?.threadId ?? child.attributes?.thread_id ?? child.attributes?.id ?? "").trim();
        const clientThreadId = String(child.attributes?.clientThreadId ?? child.attributes?.client_thread_id ?? "").trim();
        const title = String(child.attributes?.title ?? "").trim();
        const workspace = String(child.attributes?.workspace ?? child.attributes?.cwd ?? "").trim();
        const hostId = String(child.attributes?.hostId ?? child.attributes?.host_id ?? "").trim();
        if (threadId || clientThreadId) {
          child.data = {
            hName: child.type === "leafDirective" ? "div" : "span",
            hProperties: {
              "data-created-thread-id": threadId,
              "data-created-thread-client-id": clientThreadId,
              "data-created-thread-title": title,
              "data-created-thread-workspace": workspace,
              "data-created-thread-host": hostId,
            },
          };
          child.children = [];
        }
      } else if (child.type?.endsWith("Directive")) {
        const value = source.slice(child.position?.start.offset ?? 0, child.position?.end.offset ?? 0);
        return child.type === "textDirective" ? { type: "text", value, position: child.position }
          : { type: "paragraph", children: [{ type: "text", value, position: child.position }], position: child.position };
      }
      visit(child);
      return child;
    });
  };
  visit(tree);
};

// Tpzw breaks=true applies to text nodes, leaving code/math/table syntax to
// its own parser. Existing hard breaks already have their own break nodes.
const preserveMarkdownSoftBreaks = () => (tree: MarkdownNode) => {
  const visit = (node: MarkdownNode): void => {
    if (!node.children) return;
    node.children = node.children.flatMap(child => {
      if (child.type === "text" && /[\r\n]/.test(child.value ?? "")) {
        const lines = child.value!.split(/\r\n|\r|\n/);
        return lines.flatMap((value, index): MarkdownNode[] => [
          ...(index ? [{ type: "break" }] : []), ...(value ? [{ type: "text", value }] : []),
        ]);
      }
      visit(child);
      return [child];
    });
  };
  visit(tree);
};

function preserveTaskListLabels(this: { parse(source: string): MarkdownNode }) {
  const parse = this.parse.bind(this);
  return (tree: MarkdownNode, file: { toString(): string }) => {
    const source = file.toString();
    const definitions: string[] = [];
    const collectDefinitions = (node: MarkdownNode): void => {
      if ((node.type === "definition" || node.type === "footnoteDefinition") && node.identifier) {
        const label = node.identifier.replace(/[\r\n]/g, " ");
        definitions.push(node.type === "definition" ? `[${label}]: /` : `[^${label}]: reference`);
      }
      node.children?.forEach(collectDefinitions);
    };
    collectDefinitions(tree);
    const visit = (node: MarkdownNode): void => {
      if (node.type === "listItem" && typeof node.checked === "boolean") {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start !== undefined && end !== undefined) {
          const prefix = source.slice(source.lastIndexOf("\n", start - 1) + 1, start);
          const quoteCount = (prefix.match(/>/g) ?? []).length;
          const indentation = quoteCount ? prefix.slice(prefix.lastIndexOf(">") + 1).replace(/^[\t ]/, "").length : prefix.length;
          const stripPrefix = (raw: string): string => {
            let line = raw;
            for (let quote = 0; quote < quoteCount; quote++) line = line.replace(/^[\t ]*>[\t ]?/, "");
            return line.replace(new RegExp(`^[\\t ]{0,${indentation}}`), "");
          };
          const itemSource = source.slice(start, end).split("\n").map((line, index) => {
            return index === 0 ? line : stripPrefix(line);
          }).join("\n");
          // The native JcEh caller labels each checkbox with marked's own item
          // text, retaining that item's Markdown and excluding its siblings.
          const list = marked.lexer(itemSource).find((token): token is Tokens.List => token.type === "list");
          if (list?.type === "list" && list.items[0]?.task) {
            const item = list.items[0];
            node.data = { ...node.data, hProperties: { ...node.data?.hProperties, "data-markdown-task-label": item.text } };
            const firstToken = item.tokens.find((token) => token.type !== "space");
            const paragraph = node.children?.[0];
            const paragraphStart = paragraph?.position?.start.offset;
            const paragraphEnd = paragraph?.position?.end.offset;
            if (firstToken?.type === "heading" && paragraph?.type === "paragraph" && paragraphStart !== undefined && paragraphEnd !== undefined) {
              const listIndent = /^(?:[-+*]|\d+[.)])[\t ]+/.exec(itemSource)?.[0].length ?? 0;
              const offsets: { start: number; removed: number }[] = [];
              let offset = paragraphStart;
              const fragment = source.slice(paragraphStart, paragraphEnd).split("\n").map((raw, index) => {
                const line = index === 0 ? raw : stripPrefix(raw).replace(new RegExp(`^[\\t ]{0,${listIndent}}`), "");
                offsets.push({ start: offset, removed: raw.length - line.length });
                offset += raw.length + 1;
                return line;
              }).join("\n");
              if (/^ {0,3}#{1,6}(?:[\t ]|$)/.test(fragment)) {
                // Reuse this caller's configured GFM/math parser for the first
                // task paragraph. Context definitions only preserve reference
                // recognition; the real document definitions remain untouched.
                const parsed = parse(`${fragment}\n\n${definitions.join("\n")}`);
                const replacements = parsed.children?.filter((child) => (child.position?.start.offset ?? Infinity) < fragment.length) ?? [];
                if (replacements[0]?.type === "heading" && replacements[0].depth === firstToken.depth) {
                  const original = new Map<string, MarkdownNode>();
                  const key = (node: MarkdownNode) => `${node.type}:${node.position?.start.offset}:${node.position?.end.offset}`;
                  const remember = (node: MarkdownNode): void => { original.set(key(node), node); node.children?.forEach(remember); };
                  paragraph.children?.forEach(remember);
                  const sameInline = (left: MarkdownNode, right: MarkdownNode): boolean => left.type === right.type
                    && left.value === right.value && left.url === right.url && left.identifier === right.identifier
                    && left.label === right.label && left.referenceType === right.referenceType
                    && (left.children?.length ?? 0) === (right.children?.length ?? 0)
                    && (left.children?.every((child, index) => sameInline(child, right.children![index])) ?? true);
                  const relocate = (current: MarkdownNode): MarkdownNode => {
                    if (current.position) {
                      for (const point of [current.position.start, current.position.end]) {
                        const line = (point.line ?? 1) - 1;
                        const mapping = offsets[line];
                        if (!mapping) continue;
                        const column = (point.column ?? 1) - 1;
                        point.offset = mapping.start + mapping.removed + column;
                        point.column = (line === 0 ? paragraph.position?.start.column ?? 1 : 1) + mapping.removed + column;
                        point.line = (paragraph.position?.start.line ?? 1) + line;
                      }
                    }
                    current.children = current.children?.map(relocate);
                    const previous = original.get(key(current));
                    return previous && sameInline(previous, current) ? previous : current;
                  };
                  node.children!.splice(0, 1, ...replacements.map(relocate));
                }
              }
            }
          }
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

const normalizeTaskListStructure = () => (tree: MarkdownHtmlNode) => {
  const isHeading = (node: MarkdownHtmlNode | undefined) => node?.type === "element" && /^(?:h1|h2|h3)$/.test(node.tagName ?? "");
  const meaningful = (node: MarkdownHtmlNode) => node.type !== "text" || Boolean(node.value?.trim());
  const visit = (node: MarkdownHtmlNode): void => {
    if (node.type === "element" && node.tagName === "li" && node.children) {
      const properties = node.properties ??= {};
      const classes = Array.isArray(properties.className) ? properties.className : [];
      const task = classes.includes("task-list-item");
      let checkbox: MarkdownHtmlNode | undefined;
      if (task) {
        const paragraph = node.children.find((child) => child.type === "element" && child.tagName === "p");
        const parent = paragraph?.children?.some((child) => child.tagName === "input" && child.properties?.type === "checkbox") ? paragraph : node;
        const index = parent.children?.findIndex((child) => child.tagName === "input" && child.properties?.type === "checkbox") ?? -1;
        if (index >= 0) {
          checkbox = parent.children!.splice(index, 1)[0];
          const following = parent.children![index];
          if (following?.type === "text" && following.value?.startsWith(" ")) following.value = following.value.slice(1);
          if (parent === paragraph && !parent.children!.some(meaningful)) node.children.splice(node.children.indexOf(parent), 1);
          checkbox.properties = { ...checkbox.properties, ariaLabel: properties["data-markdown-task-label"] };
        }
        delete properties["data-markdown-task-label"];
      }
      const content = node.children.filter(meaningful);
      const headingEdges = {
        ...(isHeading(content[0]) ? { "data-starts-with-heading": true } : {}),
        ...(isHeading(content.at(-1)) ? { "data-ends-with-heading": true } : {}),
      };
      if (checkbox) {
        node.children = content.some(isHeading)
          ? [checkbox, { type: "element", tagName: "div", properties: { "data-markdown-copy": "contents", "data-markdown-list-item-content": "", ...headingEdges }, children: node.children }]
          : [checkbox, ...node.children];
      } else {
        Object.assign(properties, headingEdges);
      }
    }
    node.children?.forEach(visit);
  };
  visit(tree);
};

const MarkdownTaskCheckmark = createSourceIconFactory({
  "checkmark-lg-bold-12": {
    viewBox: "0 0 12 12",
    body: '<path d="M9.24743 2.02422C9.48262 1.68338 9.9495 1.5978 10.2904 1.83281C10.6312 2.0681 10.717 2.53491 10.4818 2.87578L5.69275 9.81719L5.69177 9.81621C5.40014 10.2394 4.79685 10.2966 4.432 9.93438L1.59411 7.11797C1.30019 6.82623 1.29854 6.35143 1.59021 6.05742C1.88196 5.76349 2.35675 5.7618 2.65075 6.05352L4.9154 8.30059L9.24743 2.02422Z" fill="currentColor"/>',
  },
})(["checkmark-lg-bold-12"]);

const CODE_FILE_EXTENSIONS = [
  "astro",
  "bash",
  "c",
  "cc",
  "cjs",
  "cpp",
  "cs",
  "css",
  "go",
  "h",
  "hpp",
  "htm",
  "html",
  "java",
  "js",
  "jsx",
  "json",
  "kt",
  "md",
  "mdx",
  "mjs",
  "php",
  "ps1",
  "py",
  "rb",
  "rs",
  "scss",
  "sh",
  "sql",
  "svelte",
  "toml",
  "ts",
  "tsx",
  "vue",
  "xml",
  "yaml",
  "yml",
].join("|");

const GENERIC_FILE_EXTENSIONS = [
  "7z", "avif", "bmp", "csv", "doc", "docx", "gif", "gz", "ico", "jpeg", "jpg",
  "mov", "mp3", "mp4", "odt", "pdf", "png", "ppt", "pptx", "svg", "tar", "tif", "tiff",
  "conf", "ini", "jsonl", "log", "ndjson", "rst", "txt", "tsv", "wav", "webm", "webp",
  "xls", "xlsx", "zip",
].join("|");
const externalDeliverablePathPattern = /\.(?:7z|aac|avif|bmp|csv|doc|docx|epub|flac|gif|ico|jpe?g|json|m4a|md|mov|mp3|mp4|odp|ods|odt|ogg|pdf|png|ppt|pptx|rtf|tar|tiff?|tsv|txt|wav|webm|webp|xls|xlsx|xml|ya?ml|zip)$/i;
const fileLocationSuffix = String.raw`(?::\d+(?::\d+|[-–—]\d+)?|#L\d+(?:[-–—]L?\d+)?)`;
const fileLineFragmentPattern = /^#L\d+(?:[-–—]L?\d+)?$/i;
const fileLocationLabelPattern = new RegExp(String.raw`^(.+\.[^:\s#]+)(${fileLocationSuffix})$`, "i");

const bareFileRefPattern = new RegExp(
  String.raw`(^|[\s([{'",;!?，。；：、！？“”‘’（])((?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[/\\])?(?:[^\s` + "`" + String.raw`"'<>()[\]{}|:,;!?，。；：、！？“”‘’（）]+[\\/])*[^\s` + "`" + String.raw`"'<>()[\]{}|:,;!?，。；：、！？“”‘’（）]+\.(?:${CODE_FILE_EXTENSIONS}|${GENERIC_FILE_EXTENSIONS}))(${fileLocationSuffix})?(?=$|[\s.,，。;；:：、)）\]}!?！？“”‘’])`,
  "gi",
);

const editorLinkUrl = (path: string, line: string, column?: string): string => {
  const params = new URLSearchParams({ path, line });
  if (column) params.set("column", column);
  return `minicode-file-ref:${params.toString()}`;
};

const codeFilePattern = new RegExp(String.raw`^.+\.(?:${CODE_FILE_EXTENSIONS})$`, "i");
const editorTargetPattern = /^(.+\.[a-z\d]+)(?::(\d+)(?::(\d+)|[-–—]\d+)?|#L(\d+)(?:[-–—]L?\d+)?)?$/i;

// A position needs the text editor. Keep unpositioned generic links on their
// existing file-preview route and never turn a binary fragment into a selection.
const isEditorTarget = (path: string, line?: number): boolean =>
  codeFilePattern.test(path) || (line !== undefined && line > 0 && isTextMediaType("", path));

const normalizeSlashes = (value: string): string => value.replace(/\\/g, "/").replace(/\/+/g, "/");

const isWorkspaceRelativeEditorPath = (path: string): boolean => {
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (trimmed.includes("://") || trimmed.includes(":")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.startsWith("~")) return false;
  if (/^[A-Za-z]:[/\\]/.test(trimmed) || /^file:/i.test(trimmed)) return false;
  return !trimmed.split(/[\\/]+/).some((part) => part === "..");
};

// Inside a rendered document, parent segments are legal; the workspace root
// still bounds the resolved path.
const isDocumentRelativePath = (path: string): boolean => isWorkspaceRelativeEditorPath(path.split("..").join("parent"));

const stripFileRefDecorations = (value: string, preserveLineTarget = false): string => {
  const clean = value.trim().replace(/[.,，。;；)）\]}]+$/, "");
  const path = clean.split(/[?#]/, 1)[0];
  const fragment = clean.match(/#.*$/)?.[0] ?? "";
  return preserveLineTarget && fileLineFragmentPattern.test(fragment) ? `${path}${fragment}` : path;
};

const parseEditorPathTarget = (value: string): { path: string; line?: number; column?: number } | null => {
  const match = editorTargetPattern.exec(value.trim());
  if (!match) return null;
  const line = parsePositiveInt(match[2] ?? match[4]);
  if (!isEditorTarget(match[1], line)) return null;
  return {
    path: match[1],
    line,
    column: parsePositiveInt(match[3]),
  };
};

const isCodeFilePath = (path: string): boolean => parseEditorPathTarget(path) !== null;

const splitBareFileRefs = (value: string, scope: MessageResourceScope): MarkdownNode[] | null => {
  bareFileRefPattern.lastIndex = 0;
  const parts: MarkdownNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = bareFileRefPattern.exec(value)) !== null) {
    const prefix = match[1] ?? "";
    const path = match[2] ?? "";
    const fullRef = `${path}${match[3] ?? ""}`;
    const refStart = match.index + prefix.length;
    if (!isWorkspaceRelativeEditorPath(path) && !/^[A-Za-z]:[/\\]/.test(path)) continue;
    const parsedTarget: EditorTarget = parseEditorPathTarget(fullRef) ?? { path };
    const knownTarget = knownFileTarget(parsedTarget, scope, true);
    if (!knownTarget) continue;
    if (refStart > lastIndex) {
      parts.push({ type: "text", value: value.slice(lastIndex, refStart) });
    }
    parts.push({
      type: "link",
      url: knownTarget.line ? editorLinkUrl(knownTarget.path, String(knownTarget.line), knownTarget.column?.toString())
        : `minicode-local-file:${encodeURIComponent(knownTarget.path)}`,
      children: [{ type: "text", value: fullRef }],
    });
    lastIndex = refStart + fullRef.length;
  }

  if (parts.length === 0) return null;
  if (lastIndex < value.length) parts.push({ type: "text", value: value.slice(lastIndex) });
  return parts;
};

const linkifyBareFileReferences = (scope: MessageResourceScope) => (tree: MarkdownNode) => {
  const visit = (node: MarkdownNode): void => {
    const children = node.children;
    if (!children || node.type === "link" || node.type === "code" || node.type === "inlineCode") return;

    const nextChildren: MarkdownNode[] = [];
    for (const child of children) {
      if (child.type === "text" && child.value) {
        const split = splitBareFileRefs(child.value, scope);
        if (split) {
          nextChildren.push(...split);
          continue;
        }
      }
      visit(child);
      nextChildren.push(child);
    }
    node.children = nextChildren;
  };

  visit(tree);
};

const windowsAbsolutePathPattern = /^[A-Za-z]:(?:[\\/]|%5[cC])/;

const isExplicitLocalImageUrl = (url: string): boolean => (
  url.startsWith("file://")
  || windowsAbsolutePathPattern.test(url)
  || url.startsWith("/")
);

const isLocalImageUrl = (url: string): boolean => (
  isExplicitLocalImageUrl(url)
  || isWorkspaceRelativeEditorPath(url)
);

const isInlineImageDataUrl = (url: string): boolean =>
  /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i.test(url.trim());

const isInlineAudioDataUrl = (url: string): boolean =>
  /^data:audio\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(url.trim());

const isInlineVideoDataUrl = (url: string): boolean =>
  /^data:video\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(url.trim());

const isSafeSvgReference = (value: string): boolean => {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  try {
    const parsed = new URL(trimmed, window.location.href);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

const isSafeMermaidCss = (css: string): boolean => {
  if (!css.trim()) return false;
  if (/@import|@font-face|expression\s*\(|javascript:|behavior\s*:|-moz-binding/i.test(css)) {
    return false;
  }
  const withoutFragmentUrls = css.replace(/url\(\s*(['"]?)#[^)]+\1\s*\)/gi, "");
  return !/url\s*\(/i.test(withoutFragmentUrls);
};

const sanitizeMermaidSvg = (rawSvg: string): string => {
  if (!rawSvg.trim().startsWith("<svg")) return "";
  try {
    const openingTag = rawSvg.match(/^\s*<svg\b[^>]*>/)?.[0] ?? "";
    const namespacedSvg = /\bxmlns\s*=/.test(openingTag) ? rawSvg : rawSvg.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
    const doc = new DOMParser().parseFromString(namespacedSvg, "image/svg+xml");
    if (doc.querySelector("parsererror") || doc.documentElement.localName !== "svg" || doc.documentElement.namespaceURI !== "http://www.w3.org/2000/svg") return "";
    const styles = doc.querySelectorAll("style"), firstStyle = styles[0];
    if (firstStyle && (styles.length > 1 || firstStyle.parentNode !== doc.documentElement || firstStyle.childElementCount > 0)) return "";
    // Mermaid's strict renderer emits presentation styles on arrows and labels.
    // Retain that small SVG vocabulary without allowing authored script/SMIL or
    // arbitrary HTML/CSS to escape the diagram.
    const allowedTags = new Set(["svg", "g", "defs", "style", "text", "tspan", "title", "desc", "a", "use", "image",
      "rect", "circle", "ellipse", "polygon", "polyline", "path", "line", "marker", "clippath", "mask", "pattern",
      "lineargradient", "radialgradient", "stop", "filter", "fegaussianblur", "feoffset", "fecolormatrix", "feblend",
      "fecomposite", "feflood", "femerge", "femergenode", "fedropshadow"]);
    doc.querySelectorAll("*").forEach((node) => {
      if (!allowedTags.has(node.localName.toLowerCase())) node.remove();
    });
    doc.querySelectorAll("script, foreignObject, iframe, object, embed, link, meta, animate, animateMotion, animateTransform, set").forEach((node) => {
      node.remove();
    });
    doc.querySelectorAll("style").forEach((node) => {
      if (!isSafeMermaidCss(node.textContent || "")) node.remove();
    });
    const allowedStyles = new Set(["fill", "stroke", "stroke-width", "stroke-dasharray", "stroke-dashoffset", "stroke-linecap",
      "stroke-linejoin", "fill-opacity", "stroke-opacity", "opacity", "color", "font-family", "font-size", "font-weight",
      "font-style", "letter-spacing", "text-anchor", "dominant-baseline", "width", "height", "max-width", "max-height",
      "rx", "ry", "display", "overflow", "visibility", "marker-start", "marker-mid", "marker-end"]);
    doc.querySelectorAll("*").forEach((node) => {
      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value || "";
        if (name.startsWith("on") || name === "xml:base") {
          node.removeAttribute(attr.name);
          continue;
        }
        if (name === "style") {
          const presentation = document.createElement("span").style;
          presentation.cssText = value;
          const retained = document.createElement("span").style;
          for (const property of Array.from(presentation)) {
            const declaration = presentation.getPropertyValue(property);
            if (allowedStyles.has(property) && isSafeMermaidCss(`${property}:${declaration}`)) {
              retained.setProperty(property, declaration, presentation.getPropertyPriority(property));
            }
          }
          if (retained.cssText) node.setAttribute("style", retained.cssText);
          else node.removeAttribute("style");
          continue;
        }
        if ((name === "href" || name === "xlink:href") && !isSafeSvgReference(value)) {
          node.removeAttribute(attr.name);
        }
        if (/url\s*\(/i.test(value) && !isSafeMermaidCss(`${name}:${value}`)) node.removeAttribute(attr.name);
      }
    });
    const viewBox = doc.documentElement.getAttribute("viewBox");
    if (viewBox) {
      const [, , width, height] = viewBox.trim().split(/[\s,]+/);
      if (Number(width) > 0 && Number(height) > 0 && Number.isFinite(Number(width)) && Number.isFinite(Number(height))) {
        doc.documentElement.setAttribute("width", width);
        doc.documentElement.setAttribute("height", height);
      }
    }
    return new XMLSerializer().serializeToString(doc.documentElement);
  } catch {
    return "";
  }
};

type InlineMathMatch = { raw: string; text: string };

const hasNestedExplicitMathLink = (tokens: MarkedToken[] = []): boolean => tokens.some(token =>
  (token.type === "link" && token.raw.startsWith("["))
  || (token.type !== "image" && "tokens" in token && hasNestedExplicitMathLink(token.tokens)));

// Wwdm uses a separate Marked lexer to check currency crossing link tokens.
// Keep it isolated from the global lexer used for the native task-list labels.
const mathLinkGuard = new Marked({
  gfm: true,
  breaks: true,
  tokenizer: {
    lheading: () => undefined,
    del: source => source.startsWith("~~") ? false : undefined,
    link(source) {
      const token = MarkedTokenizer.prototype.link.call(this, source);
      // The current Codex lexer rejects explicit nested links (lsky eY).
      return token?.type === "link" && hasNestedExplicitMathLink(token.tokens) ? undefined : token;
    },
    reflink(source, definitions) {
      const token = MarkedTokenizer.prototype.reflink.call(this, source, definitions);
      return token?.type === "link" && hasNestedExplicitMathLink(token.tokens) ? undefined : token;
    },
  },
});

const mathCurrencyEnd = (source: string, offset: number): boolean => {
  const prefix = source.slice(0, offset);
  if (/\s[(\p{Pi}*_]+$/u.test(prefix) && !/\s/.test(source.charAt(offset + 1))) return true;
  const quote = prefix.match(/\s(["'])$/)?.[1];
  if (quote) {
    const followingMath = matchSingleDollarMath(source.slice(offset));
    if (followingMath && source.charAt(offset + followingMath.raw.length) === quote) return true;
  }
  return false;
};

// This is Wwdm's single-dollar boundary contract, including stopping at the
// first invalid closer rather than consuming a later price/formula delimiter.
const matchSingleDollarMath = (source: string): InlineMathMatch | undefined => {
  if (!source.startsWith("$") || source.startsWith("$$") || /^\$\s/.test(source)) return;
  for (const match of source.matchAll(/\\[\s\S]|\$+|`|\n[ \t]*\n/g)) {
    const offset = match.index!;
    const delimiter = match[0];
    if (offset === 0 || delimiter.startsWith("\\")) continue;
    const before = source.charAt(offset - 1);
    const after = source.charAt(offset + 1);
    if (delimiter !== "$" || /\s/.test(before) || /\d/.test(after)
      || (before === "/" && /[A-Za-z_{]/.test(after))
      || (/^\$\d[\d,.]*\p{P}?\s/u.test(source) && mathCurrencyEnd(source, offset))) break;
    return { raw: source.slice(0, offset + 1), text: source.slice(1, offset) };
  }
};

const matchCodexInlineMath = (source: string, allowBracketMath = true): InlineMathMatch | undefined => {
  const opening = source.match(allowBracketMath ? /^(?:\\\(|\\\[|\${2,})/ : /^(?:\\\(|(?:\${2,}))/)?.[0];
  if (!opening) return matchSingleDollarMath(source);
  const closing = opening === "\\(" ? "\\)" : opening === "\\[" ? "\\]" : opening;
  let offset = -1;
  if (opening.startsWith("$")) {
    for (const match of source.matchAll(/\$+/g)) {
      if (match.index! > 0 && match[0].length === opening.length) {
        offset = match.index!;
        break;
      }
    }
  } else {
    offset = source.indexOf(closing, opening.length);
  }
  if (offset >= 0) {
    return { raw: source.slice(0, offset + closing.length), text: source.slice(opening.length, offset).trim() };
  }
};

const mathGuardLexer = (definitions: Links): Lexer => {
  const lexer = new Lexer({ ...mathLinkGuard.defaults });
  lexer.tokens.links = definitions;
  return lexer;
};

const mathTokensContainLink = (tokens: MarkedToken[], predicate: (raw: string) => boolean): boolean => {
  let found = false;
  mathLinkGuard.walkTokens(tokens, token => {
    if ((token.type === "link" || token.type === "image") && predicate(token.raw)) found = true;
  });
  return found;
};

const numericMathCrossesLink = (raw: string, source: string, definitions: Links): boolean => {
  const lexer = mathGuardLexer(definitions);
  if (mathTokensContainLink(lexer.inlineTokens(raw), link => raw.endsWith(link) || mathCurrencyEnd(source, raw.length - 1))) return true;
  const tokenizer = lexer.options.tokenizer!;
  for (const match of raw.matchAll(/!?\[|</g)) {
    const offset = match.index!;
    const tail = source.slice(offset);
    const autolink = match[0] === "<";
    let continued = source;
    let link = autolink ? tokenizer.autolink(tail) : tokenizer.link(tail) ?? tokenizer.reflink(tail, definitions);
    if (!link || link.type === "text") {
      const partial = raw.slice(offset);
      if (autolink) {
        continued = raw + ">";
        link = tokenizer.autolink(continued.slice(offset));
      } else {
        continued = raw + (/\]\(\s*<[^>\n]*$/u.test(partial) ? ">)" : ")".repeat(partial.split("(").length));
        link = tokenizer.link(continued.slice(offset));
      }
    }
    if (!link) continue;
    const end = offset + link.raw.length;
    if (end > raw.length && mathTokensContainLink(lexer.inlineTokens(continued.slice(0, end)), candidate => candidate === link.raw)) return true;
  }
  return false;
};

const mathIsInsideLink = (
  context: TokenizeContext, events: Event[], start: Point, rest: string, accepted: InlineMathMatch, definitions: Links,
): boolean => {
  const singleDollar = /^\$(?!\$)/.test(accepted.raw);
  const htmlLexer = mathGuardLexer(definitions);
  for (const [kind, token] of events) {
    if (kind === "exit" && token.type === "htmlText") htmlLexer.options.tokenizer!.tag(context.sliceSerialize(token));
  }
  if (singleDollar && htmlLexer.state.inLink) return true;
  for (let index = events.length - 1; index >= 0; index--) {
    const [kind, label] = events[index];
    if (kind !== "enter" || !["labelLink", "labelImage"].includes(label.type) || label._balanced || label._inactive) continue;
    const prefix = context.sliceSerialize({ start: label.start, end: start });
    const lexer = mathGuardLexer(definitions);
    const tokenizer = lexer.options.tokenizer!;
    const link = tokenizer.link(prefix + rest) ?? tokenizer.reflink(prefix + rest, definitions);
    // Native image alt text retains the authored delimiters for all math.
    if (link?.type === "image" || (singleDollar && link?.type === "link")) return true;
  }
  return false;
};

const isMathLineEnding = (code: Code): boolean => code === -3 || code === -4 || code === -5;

// Add Rv71's bracket flow syntax to the existing math flow tokenizer. Both
// run inside micromark containers, retaining their prefixes and continuation.
const bracketMathFlow: Construct = {
  name: "mathFlow",
  concrete: true,
  tokenize(effects, ok, nok) {
    const context = this;
    const tail = context.events.at(-1);
    const indent = tail?.[1].type === "linePrefix" ? tail[2].sliceSerialize(tail[1], true).length : 0;
    const opening: Construct = {
      partial: true,
      tokenize(checkEffects, checkOk, checkNok) {
        const token = checkEffects.enter("mathFlowFence");
        const read: State = code => {
          if (code === null || isMathLineEnding(code)) {
            checkEffects.exit("mathFlowFence");
            return /^\\\[[^\]]*$/.test(context.sliceSerialize(token)) ? checkOk(code) : checkNok(code);
          }
          checkEffects.consume(code);
          return read;
        };
        return read;
      },
    };
    const nonLazy: Construct = {
      partial: true,
      tokenize(checkEffects, checkOk, checkNok) {
        return code => {
          if (code === null) return checkOk(code);
          checkEffects.enter("lineEnding");
          checkEffects.consume(code);
          checkEffects.exit("lineEnding");
          return next => context.parser.lazy[context.now().line] ? checkNok(next) : checkOk(next);
        };
      },
    };
    const closing: Construct = {
      partial: true,
      tokenize(checkEffects, checkOk, checkNok) {
        const start: State = code => {
          if (code !== 92) return checkNok(code);
          checkEffects.enter("mathFlowFence");
          checkEffects.enter("mathFlowFenceSequence");
          checkEffects.consume(code);
          return bracket;
        };
        const bracket: State = code => {
          if (code !== 93) return checkNok(code);
          checkEffects.consume(code);
          checkEffects.exit("mathFlowFenceSequence");
          return factorySpace(checkEffects, end, "whitespace");
        };
        const end: State = code => {
          if (code === null || isMathLineEnding(code)) {
            checkEffects.exit("mathFlowFence");
            return checkOk(code);
          }
          return checkNok(code);
        };
        return factorySpace(checkEffects, start, "linePrefix", 4);
      },
    };
    const start: State = code => {
      effects.enter("mathFlow");
      effects.enter("mathFlowFence");
      return openLine(code);
    };
    const openLine: State = code => {
      if (code === null || isMathLineEnding(code)) {
        effects.exit("mathFlowFence");
        return context.interrupt ? ok(code) : effects.attempt(nonLazy, beforeClosing, after)(code);
      }
      effects.consume(code);
      return openLine;
    };
    const beforeClosing: State = code => effects.attempt(closing, after, contentStart)(code);
    const contentStart: State = code => (indent ? factorySpace(effects, content, "linePrefix", indent + 1) : content)(code);
    const content: State = code => {
      if (code === null) return after(code);
      if (isMathLineEnding(code)) return effects.attempt(nonLazy, beforeClosing, after)(code);
      effects.enter("mathFlowValue");
      return value(code);
    };
    const value: State = code => {
      if (code === null || isMathLineEnding(code)) {
        effects.exit("mathFlowValue");
        return content(code);
      }
      effects.consume(code);
      return value;
    };
    const after: State = code => {
      effects.exit("mathFlow");
      return ok(code);
    };
    return effects.check(opening, start, nok);
  },
};

function remarkCodexMath(this: Processor, options?: { allowBracketMath?: boolean }) {
  const allowBracketMath = options?.allowBracketMath ?? true;
  const processor = this as unknown as Processor<MarkdownRoot>;
  // Rv71 supplies block/multiple-dollar syntax; Wwdm adds guarded single dollars.
  remarkMath.call(processor, { singleDollarTextMath: false });
  let definitions: Links = {};
  const definitionsByTree = new WeakMap<MarkdownNode, Links>();
  const textEnds = new WeakMap<TokenizeContext, Point>();
  const parse = processor.parser!;
  processor.parser = (document, file) => {
    const previous = definitions;
    definitions = mathLinkGuard.lexer(document).links;
    try {
      const tree = parse(document, file);
      definitionsByTree.set(tree, definitions);
      return tree;
    } finally { definitions = previous; }
  };
  const extension = processor.data("micromarkExtensions")!.at(-1)!;
  const inlineMath: Construct = {
    name: "mathText",
    previous(code) { return code !== 36 || this.events.at(-1)?.[1].type === "characterEscape"; },
    tokenize(effects, ok, nok) {
      const context = this;
      const cachedEnd = textEnds.get(context);
      const eventsBefore = cachedEnd ? context.events : context.events.slice();
      let accepted: InlineMathMatch | undefined;
      let offset = 0;
      let inData = false;
      const candidate = (raw: string, start: Point): InlineMathMatch | undefined => {
        const match = matchCodexInlineMath(raw, allowBracketMath);
        return match && !(mathIsInsideLink(context, eventsBefore, start, raw, match, definitions)
          || (/^\$\.?\d/.test(raw) && numericMathCrossesLink(match.raw, raw, definitions))) ? match : undefined;
      };
      const lookahead: Construct = {
        partial: true,
        tokenize(checkEffects, checkOk, checkNok) {
          const token = checkEffects.enter("mathText");
          const read: State = code => {
            if (code === null) {
              checkEffects.exit("mathText");
              const raw = context.sliceSerialize(token);
              textEnds.set(context, token.end);
              accepted = candidate(raw, token.start);
              return accepted ? checkOk(code) : checkNok(code);
            }
            checkEffects.consume(code);
            return read;
          };
          return read;
        },
      };
      const start: State = code => {
        effects.enter("mathText");
        return consume(code);
      };
      const consume: State = code => {
        if (offset >= accepted!.raw.length) {
          if (inData) effects.exit("mathTextData");
          effects.exit("mathText");
          return ok(code);
        }
        const ending = isMathLineEnding(code);
        if (ending) {
          if (inData) { effects.exit("mathTextData"); inData = false; }
          effects.enter("lineEnding");
        } else if (!inData) {
          effects.enter("mathTextData");
          inData = true;
        }
        effects.consume(code!);
        if (ending) effects.exit("lineEnding");
        // Micromark represents CRLF as one code and tabs with virtual spaces.
        offset += code === -1 ? 0 : code === -3 ? 2 : 1;
        return consume;
      };
      // Later delimiters in this same phrasing buffer can reuse its end point
      // without repeatedly consuming the rest of a long currency paragraph.
      if (cachedEnd) {
        const startPoint = context.now();
        accepted = candidate(context.sliceSerialize({ start: startPoint, end: cachedEnd }), startPoint);
        return accepted ? start : nok;
      }
      return effects.check(lookahead, start, nok);
    },
  };
  extension.text = { 36: inlineMath, 92: { ...inlineMath, previous: undefined } };
  if (allowBracketMath) extension.flow![92] = bracketMathFlow;
  processor.data("fromMarkdownExtensions")!.push({
    exit: {
      mathText(token) {
        this.resume();
        const node = this.stack.at(-1);
        if (node?.type === "inlineMath") {
          node.value = matchCodexInlineMath(this.sliceSerialize(token), allowBracketMath)!.text;
          node.data = { ...node.data, hChildren: [{ type: "text", value: node.value }] };
        }
        this.exit(token);
      },
    },
  });
  return (tree: MarkdownNode, file: { toString(): string }) => {
    const source = file.toString();
    const visit = (node: MarkdownNode): void => {
      if (node.type === "math" || node.type === "inlineMath") {
        const value = (node.value ?? "").replace(/\r\n?/g, "\n");
        const display = node.type === "math";
        node.value = value;
        node.data = {
          ...node.data,
          hName: "span",
          hProperties: {
            ...(display ? { className: ["md-math-display"] } : {}),
            "data-math-source": value,
            "data-math-display": display,
          },
          hChildren: [{
            type: "element", tagName: "span", properties: { className: [display ? "math-display" : "math-inline"] },
            children: [{ type: "text", value }],
          }],
        };
      } else if (node.type === "code" && /^(?:math|tex)$/i.test(node.lang ?? "")) {
        node.lang = "latex";
      } else if (node.type === "image" || node.type === "imageReference") {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        const raw = start !== undefined && end !== undefined ? source.slice(start, end) : "";
        if (/\$|\\(?:\(|\[)/.test(raw)) {
          const lexer = mathGuardLexer(definitionsByTree.get(tree) ?? {});
          const tokenizer = lexer.options.tokenizer!;
          const image = tokenizer.link(raw) ?? tokenizer.reflink(raw, lexer.tokens.links);
          if (image?.type === "image") node.alt = image.text;
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

const EnableMarkdownWordWrapIcon = createSourceIconFactory({
  "text-overflow-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M7.99976 10.1411C8.28971 10.1411 8.52515 10.3766 8.52515 10.6665V13.3335C8.52497 13.6233 8.2896 13.8579 7.99976 13.8579C7.71003 13.8578 7.47454 13.6232 7.47437 13.3335V10.6665C7.47437 10.3766 7.70992 10.1412 7.99976 10.1411Z" fill="currentColor"/><path d="M10.9626 5.62939C11.1677 5.42437 11.4998 5.42437 11.7048 5.62939L13.5281 7.45264C13.8303 7.75532 13.8306 8.24583 13.5281 8.54834L11.7048 10.3716C11.4999 10.5764 11.1677 10.5762 10.9626 10.3716C10.7576 10.1666 10.7576 9.83442 10.9626 9.62939L12.0662 8.52588H2.66675C2.37696 8.52588 2.14162 8.29021 2.14136 8.00049C2.14136 7.71054 2.3768 7.4751 2.66675 7.4751H12.0662L10.9626 6.37158C10.7576 6.16656 10.7576 5.83442 10.9626 5.62939Z" fill="currentColor"/><path d="M7.99976 2.14111C8.28971 2.14111 8.52515 2.37655 8.52515 2.6665V5.3335C8.52497 5.6233 8.2896 5.85791 7.99976 5.85791C7.71003 5.85778 7.47454 5.62321 7.47437 5.3335V2.6665C7.47437 2.37664 7.70992 2.14125 7.99976 2.14111Z" fill="currentColor"/>',
  },
})(["text-overflow-light-16"]);

const CopyButton = ({ text, label, className = "code-action-btn", onCopy, onKeyDown }: {
  text: string; label?: string; className?: string; onCopy?: () => Promise<boolean>;
  onKeyDown?: React.KeyboardEventHandler<HTMLButtonElement>;
}) => {
  const { t } = useI18n();
  const [copiedSource, setCopiedSource] = useState<{ text: string } | null>(null);
  const copied = copiedSource?.text === text;
  useEffect(() => {
    if (!copiedSource) return;
    const timer = window.setTimeout(() => setCopiedSource(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedSource]);
  const handleCopy = useCallback(async () => {
    if (await (onCopy ? onCopy() : copyText(text, t("代码")))) setCopiedSource({ text });
  }, [text, t, onCopy]);
  const title = copied ? t("已复制") : label ?? t("复制代码");

  return (
    <Tip content={title} delayDuration={250}><button
      type="button"
      onClick={handleCopy}
      onKeyDown={onKeyDown}
      aria-label={title}
      className={className}
      data-markdown-copy="exclude"
    >
      {copied ? <ResourceCopiedIcon size={16} aria-hidden="true" /> : <ResourceCopyIcon size={16} aria-hidden="true" />}
    </button></Tip>
  );
};

const latexPreviewIcon = createSourceIconFactory({
  "code-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M3.58126 5.02227C3.75323 4.78888 4.08222 4.73904 4.31564 4.91094C4.54904 5.08293 4.59894 5.41189 4.42696 5.64531L2.65353 8.05156L4.42404 10.4148C4.59781 10.6469 4.55063 10.9754 4.31857 11.1492C4.0865 11.3227 3.75792 11.2757 3.58419 11.0437L1.63888 8.44707C1.46519 8.2148 1.46404 7.89551 1.63595 7.66191L3.58126 5.02227Z" fill="currentColor"/><path d="M11.6887 4.91094C11.9221 4.73894 12.2511 4.78884 12.4231 5.02227L14.3684 7.66191C14.5405 7.89554 14.5392 8.21472 14.3654 8.44707L12.4201 11.0437C12.2463 11.2756 11.9178 11.323 11.6858 11.1492C11.4538 10.9755 11.4067 10.6469 11.5803 10.4148L13.3508 8.05156L11.5774 5.64531C11.4054 5.41196 11.4555 5.08297 11.6887 4.91094Z" fill="currentColor"/><path d="M8.85372 5.10234C8.98163 4.84223 9.2967 4.73532 9.55685 4.86309C9.81654 4.99116 9.92374 5.30528 9.79611 5.56523L7.14669 10.952C7.0187 11.212 6.70467 11.3191 6.44454 11.1912C6.18458 11.0632 6.07753 10.7491 6.20529 10.4891L8.85372 5.10234Z" fill="currentColor"/>',
  },
  "eye-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M8.16885 4.80859C9.93137 4.80882 11.3603 6.23841 11.3603 8.00098C11.36 9.76328 9.93118 11.1922 8.16885 11.1924C6.40633 11.1924 4.97678 9.76342 4.97647 8.00098C4.97647 6.23827 6.40615 4.80859 8.16885 4.80859ZM8.16885 5.85938C6.98604 5.85938 6.02725 6.81817 6.02725 8.00098C6.02756 9.18352 6.98623 10.1426 8.16885 10.1426C9.35128 10.1424 10.3101 9.18339 10.3105 8.00098C10.3105 6.81831 9.35147 5.8596 8.16885 5.85938Z" fill-rule="evenodd" clip-rule="evenodd" fill="currentColor"/><path d="M8.16885 2.14258C11.3719 2.14283 13.9035 4.76035 15.1044 7.00391L15.1054 7.00293C15.4432 7.6258 15.4431 8.37514 15.1054 8.99805C13.9044 11.2416 11.3719 13.8591 8.16885 13.8594C4.96574 13.8593 2.43333 11.2416 1.23233 8.99805L1.17276 8.87988C0.895711 8.28202 0.915602 7.5869 1.23233 7.00293L1.23331 7.00391C2.43428 4.76029 4.9657 2.14266 8.16885 2.14258ZM8.16885 3.19238C5.53817 3.19246 3.28385 5.39481 2.15713 7.50098L2.15518 7.50391C1.98681 7.81461 1.98666 8.1874 2.15518 8.49805L2.15713 8.5C3.28385 10.6062 5.53817 12.8085 8.16885 12.8086C10.7995 12.8083 13.0539 10.6061 14.1806 8.5L14.1825 8.49805C14.3509 8.18746 14.3508 7.81453 14.1825 7.50391L14.1806 7.50098C13.0539 5.39486 10.7995 3.19264 8.16885 3.19238Z" fill-rule="evenodd" clip-rule="evenodd" fill="currentColor"/>',
  },
});
const LatexShowSourceIcon = latexPreviewIcon(["code-light-16"]);
const LatexShowPreviewIcon = latexPreviewIcon(["eye-light-16"]);

const PlainCodeBlock = ({ text }: { text: string }) => {
  const [wordWrap] = useMarkdownCodeBlockWordWrap();
  return (
    <pre
      style={getCodeBlockStyle(wordWrap)}
      className="code-block-source overflow-x-auto"
      data-word-wrap={wordWrap ? "true" : "false"}
      dir="ltr"
      data-markdown-copy="code-block"
      data-markdown-copy-text={text}
    >
      <code data-markdown-copy-content><CodeBlockContent text={text} /></code>
    </pre>
  );
};

const MeasuredMarkdownBlock = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => {
  const ref = useMeasuredMarkdownBlock<HTMLDivElement>();
  return <div {...props} ref={ref} className={`md-measured-block ${className}`} />;
};

const CodeBlockFrame = ({ text, language, children, allowPreview = false, showCopyButton = true }: {
  text: string; language?: string; children: React.ReactNode; allowPreview?: boolean; showCopyButton?: boolean;
}) => {
  const { t } = useI18n();
  const [wordWrap, setWordWrap] = useMarkdownCodeBlockWordWrap();
  const [sourceVisible, setSourceVisible] = useState(false);
  const canPreview = allowPreview && language?.toLowerCase() === "latex" && text.trim().length > 0
    && !/\\(?:documentclass\b|begin\s*\{document\})/.test(text);
  const showingPreview = canPreview && !sourceVisible;
  const preview = useMemo(() => {
    if (!canPreview) return null;
    const trimmed = text.trim();
    const closingDelimiter = trimmed.startsWith("\\[") ? "\\]" : trimmed.startsWith("\\(") ? "\\)" : null;
    const closingOffset = closingDelimiter ? trimmed.indexOf(closingDelimiter, 2) : -1;
    const source = closingOffset >= 0 && closingOffset + 2 === trimmed.length ? trimmed.slice(2, closingOffset).trim() : text;
    try {
      return { source, html: katex.renderToString(source, { displayMode: true, strict: "ignore", throwOnError: true }) };
    } catch {
      return null;
    }
  }, [text, canPreview]);
  const title = wordWrap ? t("禁用自动换行") : t("启用自动换行");
  const previewTitle = sourceVisible ? t("显示预览") : t("显示源码");
  const label = codeBlockLanguageLabel(language);
  const languageLabel = label === "Plain text" ? t("纯文本") : label;
  return <MeasuredMarkdownBlock className={`code-block-wrapper relative${canPreview ? " code-block-with-preview" : ""}${showingPreview ? " code-block-showing-preview" : ""}`}
    data-code-block data-source-visible={canPreview ? sourceVisible : undefined}
    data-markdown-copy="code-block" data-markdown-copy-text={text}>
    <div className={`code-block-header${canPreview ? " code-block-preview-header" : ""}`} data-markdown-copy="exclude" contentEditable={false}>
      {!showingPreview && languageLabel && <ResourceCodeIcon size={20} aria-hidden="true" />}
      <span className="code-block-title">{languageLabel}</span>
      <div className="code-block-controls" data-code-block-controls role="presentation"
        onMouseDown={canPreview ? event => { if (event.currentTarget.contains(event.target as Node)) event.preventDefault(); } : undefined}>
        {canPreview && <Tip content={previewTitle} delayDuration={250}><button type="button" className="code-action-btn"
          aria-label={previewTitle} onClick={() => setSourceVisible(visible => !visible)}>
          {sourceVisible ? <LatexShowPreviewIcon size={16} aria-hidden="true" /> : <LatexShowSourceIcon size={16} aria-hidden="true" />}
        </button></Tip>}
        <Tip content={title} delayDuration={250}><button type="button" className="code-action-btn"
          aria-label={title} aria-pressed={wordWrap} onClick={() => setWordWrap(previous => !previous)}>
          {wordWrap ? <DisableWordWrap size={16} aria-hidden="true" /> : <EnableMarkdownWordWrapIcon size={16} aria-hidden="true" />}
        </button></Tip>
        {showCopyButton && <CopyButton text={text} />}
      </div>
    </div>
    <div data-code-block-source hidden={showingPreview} ref={element => { element?.toggleAttribute("inert", Boolean(showingPreview)); }}>{children}</div>
    {canPreview && <div data-code-block-preview data-markdown-copy={sourceVisible ? "exclude" : "contents"}
      contentEditable={false} hidden={sourceVisible} ref={element => { element?.toggleAttribute("inert", sourceVisible); }}>
      {preview ? <span className="md-math-display" data-math-display="true" data-math-source={preview.source}
        dangerouslySetInnerHTML={{ __html: preview.html }} /> : <div data-code-block-source data-markdown-copy="code-block" dir="ltr">{children}</div>}
    </div>}
  </MeasuredMarkdownBlock>;
};

const MarkdownCodeFence = ({ text, language, resolvedTheme, isCodeFenceOpen, allowWideBlocks = false }: {
  text: string; language?: string; resolvedTheme: ResolvedTheme; isCodeFenceOpen: boolean; allowWideBlocks?: boolean;
}) => {
  const name = language?.trim().split(/\s+/, 1)[0].toLowerCase();
  const canonical = name === "math" || name === "tex" ? "latex" : name;
  if (canonical === "mermaid") return <MermaidBlock chart={text} resolvedTheme={resolvedTheme}
    isCodeFenceOpen={isCodeFenceOpen} allowWideBlocks={allowWideBlocks} />;
  return <CodeBlockFrame text={text} language={canonical ?? language} allowPreview={!isCodeFenceOpen} showCopyButton={!isCodeFenceOpen}>
    <CodeThemeHighlighter language={language ? canonical ?? language : undefined} resolvedTheme={resolvedTheme} isStreaming={isCodeFenceOpen}>
      {text}
    </CodeThemeHighlighter>
  </CodeBlockFrame>;
};

type MermaidEngine = typeof import("mermaid").default;
type MermaidLayout = import("mermaid").LayoutLoaderDefinition;
type MermaidThemeVariables = Record<string, string>;
type MermaidChatTheme = "default" | "blue" | "green" | "yellow" | "pink" | "orange" | "purple" | "black";

// TRyd.g's authored node class colors: [light, dark] x [fill, stroke, text].
const mermaidNodeClassPalettes: Record<string, readonly [readonly [string, string, string], readonly [string, string, string]]> = {
  "alpha-0": [["#ffffff","#e6e6e6","#0d0d0d"],["#212121","#3c3c3c","#ffffff"]],
  "alpha-01": [["#fcfcfc","#e4e4e4","#0d0d0d"],["#242424","#3f3f3f","#ffffff"]],
  "alpha-02": [["#fafafa","#e2e2e2","#0d0d0d"],["#252525","#404040","#ffffff"]],
  "alpha-04": [["#f6f6f6","#dedede","#0d0d0d"],["#2a2a2a","#444444","#ffffff"]],
  "alpha-05": [["#f3f3f3","#dcdcdc","#0d0d0d"],["#2c2c2c","#464646","#ffffff"]],
  "alpha-06": [["#f1f1f1","#dadada","#0d0d0d"],["#2e2e2e","#474747","#ffffff"]],
  "alpha-08": [["#ececec","#d5d5d5","#0d0d0d"],["#323232","#4b4b4b","#ffffff"]],
  "alpha-10": [["#e6e6e6","#d0d0d0","#0d0d0d"],["#383838","#505050","#ffffff"]],
  "alpha-12": [["#e2e2e2","#cccccc","#0d0d0d"],["#3c3c3c","#545454","#ffffff"]],
  "alpha-15": [["#dbdbdb","#c6c6c6","#0d0d0d"],["#424242","#595959","#ffffff"]],
  "alpha-16": [["#d8d8d8","#c3c3c3","#0d0d0d"],["#454545","#5c5c5c","#ffffff"]],
  "alpha-20": [["#cfcfcf","#bbbbbb","#0d0d0d"],["#4d4d4d","#636363","#ffffff"]],
  "alpha-25": [["#c2c2c2","#b0b0b0","#0d0d0d"],["#595959","#6d6d6d","#ffffff"]],
  "alpha-30": [["#b6b6b6","#a5a5a5","#0d0d0d"],["#646464","#777777","#ffffff"]],
  "alpha-35": [["#ababab","#9b9b9b","#0d0d0d"],["#6e6e6e","#808080","#ffffff"]],
  "alpha-40": [["#9e9e9e","#8f8f8f","#0d0d0d"],["#7a7a7a","#8a8a8a","#000000"]],
  "alpha-50": [["#868686","#7a7a7a","#0d0d0d"],["#909090","#9d9d9d","#000000"]],
  "alpha-60": [["#6e6e6e","#646464","#ffffff"],["#a6a6a6","#b1b1b1","#000000"]],
  "alpha-70": [["#565656","#4f4f4f","#ffffff"],["#bcbcbc","#c4c4c4","#000000"]],
  "alpha-base": [["#0d0d0d","#0d0d0d","#ffffff"],["#ffffff","#ffffff","#000000"]],
  "black": [["#000000","#010101","#ffffff"],["#000000","#1f1f1f","#ffffff"]],
  "blue": [["#deefff","#9cc4fc","#2c67c5"],["#1d2e3e","#295088","#ffffff"]],
  "blue-100": [["#a4cdfb","#95b9e3","#0d0d0d"],["#a4cdfb","#afd3fb","#000000"]],
  "blue-1000": [["#020d18","#030d17","#ffffff"],["#020d18","#212a34","#ffffff"]],
  "blue-200": [["#63a8f8","#5a98e0","#0d0d0d"],["#63a8f8","#76b3f9","#000000"]],
  "blue-25": [["#f6fafe","#dee2e5","#0d0d0d"],["#f6fafe","#f7fbfe","#000000"]],
  "blue-300": [["#539af8","#4c8ce0","#0d0d0d"],["#539af8","#68a6f9","#000000"]],
  "blue-400": [["#3a83f7","#3577df","#0d0d0d"],["#3a83f7","#5292f8","#000000"]],
  "blue-50": [["#e8f3fe","#d2dce5","#0d0d0d"],["#e8f3fe","#ebf4fe","#000000"]],
  "blue-500": [["#2c67c5","#295eb2","#ffffff"],["#2c67c5","#4679cc","#ffffff"]],
  "blue-600": [["#1f4e94","#1d4786","#ffffff"],["#1f4e94","#3a64a1","#ffffff"]],
  "blue-700": [["#173e76","#16396b","#ffffff"],["#173e76","#335587","#ffffff"]],
  "blue-75": [["#d1e5fd","#bdcfe5","#0d0d0d"],["#d1e5fd","#d7e8fd","#000000"]],
  "blue-800": [["#133463","#12305a","#ffffff"],["#133463","#304d76","#ffffff"]],
  "blue-900": [["#0c274a","#0c2444","#ffffff"],["#0c274a","#2a4160","#ffffff"]],
  "blue-950": [["#000e1a","#010e19","#ffffff"],["#000e1a","#1f2b36","#ffffff"]],
  "blue-a100": [["#b0cdfc","#9fb9e4","#0d0d0d"],["#2b4877","#455e88","#ffffff"]],
  "blue-a200": [["#89b5fa","#7ca4e2","#0d0d0d"],["#305ca1","#4970ac","#ffffff"]],
  "blue-a25": [["#f7faff","#dfe2e6","#0d0d0d"],["#222529","#3d4043","#ffffff"]],
  "blue-a300": [["#619cf9","#588de1","#0d0d0d"],["#356fcc","#4e81d2","#ffffff"]],
  "blue-a50": [["#deefff","#c9d8e6","#0d0d0d"],["#1d2e3e","#384755","#ffffff"]],
  "blue-a75": [["#c0e0ff","#aecae6","#0d0d0d"],["#193a59","#35526d","#ffffff"]],
  "border": [["#e6e6e6","#d0d0d0","#0d0d0d"],["#3c3c3c","#545454","#ffffff"]],
  "border-strong": [["#dbdbdb","#c6c6c6","#0d0d0d"],["#4d4d4d","#636363","#ffffff"]],
  "border-subtle": [["#f3f3f3","#dcdcdc","#0d0d0d"],["#2e2e2e","#474747","#ffffff"]],
  "caution": [["#fefaf0","#fdf6e2","#95611f"],["#42391c","#5e4e18","#d9a337"]],
  "caution-solid": [["#b8802b","#a77428","#0d0d0d"],["#b8802b","#c18f45","#000000"]],
  "danger": [["#fff0f0","#ffe2e2","#000000"],["#442626","#612b2a","#ff6764"]],
  "danger-solid": [["#fa423e","#e23d39","#0d0d0d"],["#fa423e","#fb5955","#000000"]],
  "discovery": [["#f8f5fe","#f1ebfd","#7849d1"],["#322841","#402e5c","#b897f4"]],
  "discovery-solid": [["#8952ee","#7c4bd7","#ffffff"],["#8952ee","#9767f0","#ffffff"]],
  "gray": [["#ededed","#cdcdcd","#303030"],["#181818","#212121","#afafaf"]],
  "gray-0": [["#ffffff","#e6e6e6","#0d0d0d"],["#0d0d0d","#2a2a2a","#ffffff"]],
  "gray-100": [["#ededed","#d6d6d6","#0d0d0d"],["#181818","#343434","#ffffff"]],
  "gray-1000": [["#0d0d0d","#0d0d0d","#ffffff"],["#ffffff","#ffffff","#000000"]],
  "gray-150": [["#dfdfdf","#cacaca","#0d0d0d"],["#1c1c1c","#383838","#ffffff"]],
  "gray-200": [["#cdcdcd","#b9b9b9","#0d0d0d"],["#212121","#3c3c3c","#ffffff"]],
  "gray-25": [["#fcfcfc","#e4e4e4","#0d0d0d"],["#101010","#2d2d2d","#ffffff"]],
  "gray-250": [["#b9b9b9","#a7a7a7","#0d0d0d"],["#282828","#424242","#ffffff"]],
  "gray-300": [["#afafaf","#9e9e9e","#0d0d0d"],["#303030","#494949","#ffffff"]],
  "gray-350": [["#9f9f9f","#909090","#0d0d0d"],["#393939","#515151","#ffffff"]],
  "gray-400": [["#8f8f8f","#828282","#0d0d0d"],["#414141","#585858","#ffffff"]],
  "gray-450": [["#767676","#6b6b6b","#000000"],["#4f4f4f","#646464","#ffffff"]],
  "gray-50": [["#f9f9f9","#e1e1e1","#0d0d0d"],["#131313","#303030","#ffffff"]],
  "gray-500": [["#5d5d5d","#555555","#ffffff"],["#5d5d5d","#717171","#ffffff"]],
  "gray-550": [["#4f4f4f","#484848","#ffffff"],["#767676","#878787","#000000"]],
  "gray-600": [["#414141","#3c3c3c","#ffffff"],["#8f8f8f","#9d9d9d","#000000"]],
  "gray-650": [["#393939","#353535","#ffffff"],["#9f9f9f","#ababab","#000000"]],
  "gray-700": [["#303030","#2c2c2c","#ffffff"],["#afafaf","#b9b9b9","#000000"]],
  "gray-75": [["#f3f3f3","#dcdcdc","#0d0d0d"],["#161616","#323232","#ffffff"]],
  "gray-750": [["#282828","#252525","#ffffff"],["#b9b9b9","#c2c2c2","#000000"]],
  "gray-800": [["#212121","#1f1f1f","#ffffff"],["#cdcdcd","#d3d3d3","#000000"]],
  "gray-850": [["#1c1c1c","#1a1a1a","#ffffff"],["#dcdcdc","#e0e0e0","#000000"]],
  "gray-900": [["#181818","#171717","#ffffff"],["#ededed","#efefef","#000000"]],
  "gray-925": [["#161616","#151515","#ffffff"],["#f3f3f3","#f4f4f4","#000000"]],
  "gray-950": [["#131313","#121212","#ffffff"],["#f3f3f3","#f4f4f4","#000000"]],
  "gray-975": [["#101010","#101010","#ffffff"],["#f9f9f9","#fafafa","#000000"]],
  "green": [["#daf4e4","#9dd8a5","#2c6732"],["#1d3827","#35703e","#ffffff"]],
  "green-100": [["#9fddb1","#90c8a0","#0d0d0d"],["#9fddb1","#abe1ba","#000000"]],
  "green-1000": [["#041208","#051109","#ffffff"],["#041208","#232f26","#ffffff"]],
  "green-200": [["#83d197","#77bd89","#0d0d0d"],["#83d197","#92d7a4","#000000"]],
  "green-25": [["#effaf3","#d8e2dc","#0d0d0d"],["#effaf3","#f1fbf4","#000000"]],
  "green-300": [["#6bc67f","#61b373","#0d0d0d"],["#6bc67f","#7dcd8f","#000000"]],
  "green-400": [["#53b559","#4ca451","#0d0d0d"],["#53b559","#68be6d","#000000"]],
  "green-50": [["#def3e5","#c9dccf","#0d0d0d"],["#def3e5","#e2f4e8","#000000"]],
  "green-500": [["#48a04c","#429146","#0d0d0d"],["#48a04c","#5eac62","#000000"]],
  "green-600": [["#3a843f","#35783a","#ffffff"],["#3a843f","#529356","#ffffff"]],
  "green-700": [["#2c6732","#295e2e","#ffffff"],["#2c6732","#46794b","#ffffff"]],
  "green-75": [["#c2eace","#b0d3ba","#0d0d0d"],["#c2eace","#c9edd4","#000000"]],
  "green-800": [["#1f4e25","#1d4723","#ffffff"],["#1f4e25","#3a6440","#ffffff"]],
  "green-900": [["#14361a","#133219","#ffffff"],["#14361a","#314e36","#ffffff"]],
  "green-950": [["#011c0b","#021a0b","#ffffff"],["#011c0b","#203829","#ffffff"]],
  "green-a100": [["#b1deb4","#a0c9a3","#0d0d0d"],["#38643a","#507752","#ffffff"]],
  "green-a200": [["#98d39b","#8abf8d","#0d0d0d"],["#3f7a43","#568a5a","#ffffff"]],
  "green-a25": [["#f2f9f2","#dbe1db","#0d0d0d"],["#252d25","#404740","#ffffff"]],
  "green-a300": [["#7ec883","#72b577","#0d0d0d"],["#46904b","#5c9d61","#000000"]],
  "green-a50": [["#daf4e4","#c5dcce","#0d0d0d"],["#1d3827","#385041","#ffffff"]],
  "green-a75": [["#b6eacb","#a5d3b8","#0d0d0d"],["#194d2d","#356347","#ffffff"]],
  "info": [["#f7faff","#f0f5ff","#000000"],["#1d2e3e","#1a3957","#539af8"]],
  "info-solid": [["#3a83f7","#3577df","#0d0d0d"],["#3a83f7","#5292f8","#000000"]],
  "orange": [["#fee7db","#f6b48d","#87401d"],["#442d21","#95532c","#ffffff"]],
  "orange-100": [["#f4ba96","#dca888","#0d0d0d"],["#f4ba96","#f5c2a3","#000000"]],
  "orange-1000": [["#1f1209","#1d1109","#ffffff"],["#1f1209","#3a2f27","#ffffff"]],
  "orange-200": [["#f1a275","#da936a","#0d0d0d"],["#f1a275","#f3ad86","#000000"]],
  "orange-25": [["#fdf5f1","#e5ddda","#0d0d0d"],["#fdf5f1","#fdf6f3","#000000"]],
  "orange-300": [["#ef8b57","#d87e4f","#0d0d0d"],["#ef8b57","#f1996b","#000000"]],
  "orange-400": [["#ee7c37","#d77133","#0d0d0d"],["#ee7c37","#f08c4f","#000000"]],
  "orange-50": [["#fbe8db","#e3d2c6","#0d0d0d"],["#fbe8db","#fbebdf","#000000"]],
  "orange-500": [["#d25e28","#be5625","#0d0d0d"],["#d25e28","#d77242","#000000"]],
  "orange-600": [["#ac4f23","#9c4821","#ffffff"],["#ac4f23","#b6643e","#ffffff"]],
  "orange-700": [["#87401d","#7b3b1b","#ffffff"],["#87401d","#965738","#ffffff"]],
  "orange-75": [["#f7d1b8","#dfbda7","#0d0d0d"],["#f7d1b8","#f8d7c1","#000000"]],
  "orange-800": [["#653218","#5c2e17","#ffffff"],["#653218","#784b34","#ffffff"]],
  "orange-900": [["#45240d","#3f220d","#ffffff"],["#45240d","#5c3f2a","#ffffff"]],
  "orange-950": [["#281105","#251106","#ffffff"],["#281105","#422e23","#ffffff"]],
  "orange-a100": [["#f7c09f","#dfae90","#0d0d0d"],["#834d2c","#926346","#ffffff"]],
  "orange-a200": [["#f4aa7d","#dc9a72","#0d0d0d"],["#a65c2f","#b17048","#ffffff"]],
  "orange-a25": [["#fef6f1","#e5deda","#0d0d0d"],["#2f2723","#48413e","#ffffff"]],
  "orange-a300": [["#f1955d","#da8755","#0d0d0d"],["#c76b33","#ce7d4c","#000000"]],
  "orange-a50": [["#fee7db","#e5d1c6","#0d0d0d"],["#442d21","#5b473c","#ffffff"]],
  "orange-a75": [["#feceb6","#e5baa5","#0d0d0d"],["#693921","#7b513c","#ffffff"]],
  "pink": [["#ffe6f2","#f8b4d4","#000000"],["#452c38","#924e6e","#ffffff"]],
  "pink-100": [["#fbbfd7","#e3adc2","#0d0d0d"],["#fbbfd7","#fbc7dc","#000000"]],
  "pink-1000": [["#1d0f15","#1b0f14","#ffffff"],["#1d0f15","#382c31","#ffffff"]],
  "pink-200": [["#f8a6c8","#e096b5","#0d0d0d"],["#f8a6c8","#f9b1cf","#000000"]],
  "pink-25": [["#fef8fb","#e5e0e3","#0d0d0d"],["#fef8fb","#fef9fb","#000000"]],
  "pink-300": [["#f68ebc","#de81aa","#0d0d0d"],["#f68ebc","#f79cc4","#000000"]],
  "pink-400": [["#f077af","#d96c9e","#0d0d0d"],["#f077af","#f288b9","#000000"]],
  "pink-50": [["#fdedf4","#e5d6dc","#0d0d0d"],["#fdedf4","#fdeff5","#000000"]],
  "pink-500": [["#cf6194","#bb5886","#0d0d0d"],["#cf6194","#d574a1","#000000"]],
  "pink-600": [["#ab4f7a","#9b486f","#ffffff"],["#ab4f7a","#b5648a","#ffffff"]],
  "pink-700": [["#873e60","#7b3958","#ffffff"],["#873e60","#965573","#ffffff"]],
  "pink-75": [["#fcd8e7","#e4c3d1","#0d0d0d"],["#fcd8e7","#fcddea","#000000"]],
  "pink-800": [["#663049","#5d2c43","#ffffff"],["#663049","#79495f","#ffffff"]],
  "pink-900": [["#462132","#401f2e","#ffffff"],["#462132","#5c3c4b","#ffffff"]],
  "pink-950": [["#29101c","#26101a","#ffffff"],["#29101c","#432d38","#ffffff"]],
  "pink-a100": [["#f8c2db","#e0b0c6","#0d0d0d"],["#7e4861","#8e5e74","#ffffff"]],
  "pink-a200": [["#f6adcf","#de9dbb","#0d0d0d"],["#9d5576","#a96a87","#ffffff"]],
  "pink-a25": [["#fef4f9","#e5dce1","#0d0d0d"],["#31282c","#4a4246","#ffffff"]],
  "pink-a300": [["#f498c2","#dc8ab0","#0d0d0d"],["#be628d","#c6759b","#000000"]],
  "pink-a50": [["#ffe6f2","#e6d0db","#0d0d0d"],["#452c38","#5c4650","#ffffff"]],
  "pink-a75": [["#ffd4e8","#e6c0d2","#0d0d0d"],["#5f3448","#724d5e","#ffffff"]],
  "purple": [["#efe5fe","#c1a3f7","#4e2f88"],["#322841","#593b8f","#ffffff"]],
  "purple-100": [["#c9b1f6","#b6a0de","#0d0d0d"],["#c9b1f6","#d0baf7","#000000"]],
  "purple-1000": [["#0f0a18","#0f0a17","#ffffff"],["#0f0a18","#2c2834","#ffffff"]],
  "purple-200": [["#b897f4","#a789dc","#0d0d0d"],["#b897f4","#c1a4f5","#000000"]],
  "purple-25": [["#f8f5fd","#e0dde5","#0d0d0d"],["#f8f5fd","#f9f6fd","#000000"]],
  "purple-300": [["#a67df2","#9672db","#0d0d0d"],["#a67df2","#b18df4","#000000"]],
  "purple-400": [["#8952ee","#7c4bd7","#ffffff"],["#8952ee","#9767f0","#ffffff"]],
  "purple-50": [["#ede5fc","#d6cfe4","#0d0d0d"],["#ede5fc","#efe8fc","#000000"]],
  "purple-500": [["#7849d1","#6d43bd","#ffffff"],["#7849d1","#885fd7","#ffffff"]],
  "purple-600": [["#643cae","#5b379e","#ffffff"],["#643cae","#7754b8","#ffffff"]],
  "purple-700": [["#4e2f88","#472c7b","#ffffff"],["#4e2f88","#644896","#ffffff"]],
  "purple-75": [["#ddcffa","#c8bbe2","#0d0d0d"],["#ddcffa","#e1d5fb","#000000"]],
  "purple-800": [["#3b2366","#36215d","#ffffff"],["#3b2366","#533e79","#ffffff"]],
  "purple-900": [["#291947","#261841","#ffffff"],["#291947","#43355d","#ffffff"]],
  "purple-950": [["#160c25","#150c23","#ffffff"],["#160c25","#322a40","#ffffff"]],
  "purple-a100": [["#cab1f7","#b7a0df","#0d0d0d"],["#50377d","#654f8d","#ffffff"]],
  "purple-a200": [["#b897f5","#a789dd","#0d0d0d"],["#5f3e9c","#7255a8","#ffffff"]],
  "purple-a25": [["#f8f5fe","#e0dde5","#0d0d0d"],["#27242d","#413f47","#ffffff"]],
  "purple-a300": [["#a77df2","#9772db","#0d0d0d"],["#6f46bb","#815cc3","#ffffff"]],
  "purple-a50": [["#efe5fe","#d8cfe5","#0d0d0d"],["#322841","#4b4258","#ffffff"]],
  "purple-a75": [["#e1cefd","#cbbae5","#0d0d0d"],["#402e5d","#574771","#ffffff"]],
  "red": [["#fee1e0","#fc9592","#911e1b"],["#442626","#9b3331","#ffffff"]],
  "red-100": [["#ffa4a2","#e69593","#0d0d0d"],["#ffa4a2","#ffafad","#000000"]],
  "red-1000": [["#1f0909","#1d0909","#ffffff"],["#1f0909","#3a2727","#ffffff"]],
  "red-200": [["#ff8583","#e67977","#0d0d0d"],["#ff8583","#ff9492","#000000"]],
  "red-25": [["#fff0f0","#e6d9d9","#0d0d0d"],["#fff0f0","#fff2f2","#000000"]],
  "red-300": [["#ff6764","#e65e5b","#0d0d0d"],["#ff6764","#ff7977","#000000"]],
  "red-400": [["#fa423e","#e23d39","#0d0d0d"],["#fa423e","#fb5955","#000000"]],
  "red-50": [["#ffe1e0","#e6cbca","#0d0d0d"],["#ffe1e0","#ffe5e4","#000000"]],
  "red-500": [["#ff002a","#e60127","#0d0d0d"],["#ff002a","#ff1f44","#000000"]],
  "red-600": [["#ba2623","#a82321","#ffffff"],["#ba2623","#c2403e","#ffffff"]],
  "red-700": [["#911e1b","#841c1a","#ffffff"],["#911e1b","#9e3937","#ffffff"]],
  "red-75": [["#ffc6c5","#e6b3b2","#0d0d0d"],["#ffc6c5","#ffcdcc","#000000"]],
  "red-800": [["#6e1615","#641514","#ffffff"],["#6e1615","#803231","#ffffff"]],
  "red-900": [["#4d100e","#46100e","#ffffff"],["#4d100e","#632d2b","#ffffff"]],
  "red-950": [["#280b0a","#250b0a","#ffffff"],["#280b0a","#422928","#ffffff"]],
  "red-a100": [["#fda5a3","#e59694","#0d0d0d"],["#89312f","#974a48","#ffffff"]],
  "red-a200": [["#fc8684","#e47a78","#0d0d0d"],["#ac3634","#b64e4d","#ffffff"]],
  "red-a25": [["#fff0f0","#e6d9d9","#0d0d0d"],["#322423","#4b3f3e","#ffffff"]],
  "red-a300": [["#fb6a67","#e3615e","#0d0d0d"],["#cc3b38","#d25350","#ffffff"]],
  "red-a50": [["#fee1e0","#e5cbca","#0d0d0d"],["#442626","#5b4040","#ffffff"]],
  "red-a75": [["#fec7c5","#e5b4b2","#0d0d0d"],["#622b2a","#754544","#ffffff"]],
  "success": [["#f2f9f2","#e6f4e6","#2c6732"],["#1d3827","#194b2d","#53b559"]],
  "success-solid": [["#48a04c","#429146","#0d0d0d"],["#3a843f","#529356","#ffffff"]],
  "surface": [["#ffffff","#e6e6e6","#0d0d0d"],["#212121","#3c3c3c","#ffffff"]],
  "surface-elevated": [["#ffffff","#e6e6e6","#0d0d0d"],["#303030","#494949","#ffffff"]],
  "surface-elevated-secondary": [["#f9f9f9","#e1e1e1","#0d0d0d"],["#414141","#585858","#ffffff"]],
  "surface-inverted": [["#0d0d0d","#0d0d0d","#ffffff"],["#ffffff","#ffffff","#000000"]],
  "surface-secondary": [["#f9f9f9","#e1e1e1","#0d0d0d"],["#181818","#343434","#ffffff"]],
  "surface-soft": [["#f3f3f3","#dcdcdc","#0d0d0d"],["#323232","#4b4b4b","#ffffff"]],
  "surface-tertiary": [["#f3f3f3","#dcdcdc","#0d0d0d"],["#131313","#303030","#ffffff"]],
  "warning": [["#fef6f1","#fdede4","#87401d"],["#442d21","#613721","#ffffff"]],
  "warning-solid": [["#d25e28","#be5625","#0d0d0d"],["#d25e28","#d77242","#000000"]],
  "white": [["#ffffff","#e6e6e6","#0d0d0d"],["#ffffff","#ffffff","#000000"]],
  "yellow": [["#fff6d9","#fbe095","#95611f"],["#42391c","#93782e","#ffffff"]],
  "yellow-100": [["#fae598","#e2cf8a","#0d0d0d"],["#fae598","#fbe8a5","#000000"]],
  "yellow-1000": [["#221403","#201304","#ffffff"],["#221403","#3d3122","#ffffff"]],
  "yellow-200": [["#f9dc78","#e1c76d","#0d0d0d"],["#f9dc78","#fae088","#000000"]],
  "yellow-25": [["#fefbee","#e5e3d7","#0d0d0d"],["#fefbee","#fefbf0","#000000"]],
  "yellow-300": [["#f8d45d","#e0c055","#0d0d0d"],["#f8d45d","#f9d971","#000000"]],
  "yellow-400": [["#f6c543","#deb23d","#0d0d0d"],["#f6c543","#f7cc5a","#000000"]],
  "yellow-50": [["#fdf6dc","#e5dec7","#0d0d0d"],["#fdf6dc","#fdf7e0","#000000"]],
  "yellow-500": [["#d9a337","#c49433","#0d0d0d"],["#d9a337","#deae4f","#000000"]],
  "yellow-600": [["#b8802b","#a77428","#0d0d0d"],["#b8802b","#c18f45","#000000"]],
  "yellow-700": [["#95611f","#87581d","#ffffff"],["#95611f","#a2743a","#ffffff"]],
  "yellow-75": [["#fcefbe","#e4d8ac","#0d0d0d"],["#fcefbe","#fcf1c6","#000000"]],
  "yellow-800": [["#734615","#694014","#ffffff"],["#734615","#845c31","#ffffff"]],
  "yellow-900": [["#51300c","#4a2c0c","#ffffff"],["#51300c","#66492a","#ffffff"]],
  "yellow-950": [["#261d00","#231b01","#ffffff"],["#261d00","#40381f","#ffffff"]],
  "yellow-a100": [["#fbe5aa","#e3cf9a","#0d0d0d"],["#816b30","#907d49","#ffffff"]],
  "yellow-a200": [["#fadd90","#e2c883","#0d0d0d"],["#9e8135","#aa904e","#000000"]],
  "yellow-a25": [["#fefaf0","#e5e2d9","#0d0d0d"],["#322e24","#4b473f","#ffffff"]],
  "yellow-a300": [["#f8d474","#e0c069","#0d0d0d"],["#bf9b3a","#c7a752","#000000"]],
  "yellow-a50": [["#fff6d9","#e6dec4","#0d0d0d"],["#42391c","#595138","#ffffff"]],
  "yellow-a75": [["#ffefba","#e6d8a8","#0d0d0d"],["#5d4d18","#716334","#ffffff"]],
};

// Gm2m.G accepts an explicit chat theme separately from the chrome accent.
// Mini has no account chatTheme source; callers without that source use the
// computed accent branch rather than inferring an account theme from its name.
const mermaidChatPalettes: Record<Exclude<MermaidChatTheme, "default">, Record<ResolvedTheme, { node: string; decision: string; text: string; line: string; label?: string; labelBorder?: string }>> = {
  blue: { light: { node: "#e5f3ff", decision: "#f5faff", text: "#004f99", line: "#cedbe5" }, dark: { node: "#00284d", decision: "#000e1a", text: "#99ceff", line: "#1a3e5f" } },
  green: { light: { node: "#d9f4e4", decision: "#edfaf2", text: "#00692a", line: "#c3dccd", labelBorder: "#a6d3b8" }, dark: { node: "#003716", decision: "#021c0c", text: "#8cdfad", line: "#1a4b2d" } },
  yellow: { light: { node: "#fff6d9", decision: "#fffbed", text: "#6e5400", line: "#e5ddc3" }, dark: { node: "#4d3b00", decision: "#271d00", text: "#ffe48c", line: "#5f4f1a" } },
  pink: { light: { node: "#ffe8f3", decision: "#fff4f9", text: "#963c67", line: "#e5d1db" }, dark: { node: "#4d1f34", decision: "#29101c", text: "#ffbada", line: "#5f3548" } },
  orange: { light: { node: "#ffe7d9", decision: "#fff5f0", text: "#6d2e0f", line: "#e5d0c3" }, dark: { node: "#4a2206", decision: "#281105", text: "#ffb790", line: "#5c381f" } },
  purple: { light: { node: "#efe5fe", decision: "#f9f5fe", text: "#6b3ab4", line: "#d7cee5" }, dark: { node: "#2c184a", decision: "#170c26", text: "#ceb0fb", line: "#412f5c" } },
  black: { light: { node: "#f3f3f3", decision: "#f9f9f9", text: "#414141", line: "#dbdbdb", label: "#fcfcfc" }, dark: { node: "#181818", decision: "#131313", text: "#e8e8e8", line: "#2f2f2f" } },
};

export function mermaidThemeVariables(resolvedTheme: ResolvedTheme, chatTheme?: MermaidChatTheme, variables?: Record<string, string>): MermaidThemeVariables {
  const style = getComputedStyle(document.documentElement);
  const dark = resolvedTheme === "dark";
  const fallbackColor = (token: string, light: string, night = light) => {
    const value = style.getPropertyValue(token).trim() || (dark ? night : light);
    const rgb = formatRgb(value);
    return rgb?.startsWith("rgba(") ? rgb : formatHex(value) ?? (dark ? night : light);
  };
  const measuring = document.createElement("span");
  measuring.style.display = "none";
  document.body.append(measuring);
  try {
    const color = (value: string | undefined, fallback: string) => {
      const authored = value?.trim() || fallback;
      measuring.style.color = "";
      measuring.style.color = authored;
      const computed = getComputedStyle(measuring).color || authored;
      const rgb = formatRgb(computed) ?? formatRgb(authored);
      return rgb?.startsWith("rgba(") ? rgb : formatHex(computed) ?? formatHex(authored) ?? fallback;
    };
    const inputColor = (name: string, fallback: string) => color(variables?.[name], fallback);
    const overrideColor = (name: string, fallback: string) => color(style.getPropertyValue(name).trim() || `var(${name}, ${fallback})`, fallback);
    const surface = inputColor("--background", fallbackColor("--surface-base", "#ffffff", "#181818"));
    const secondary = inputColor("--secondary", fallbackColor("--surface-soft", "#f5f5f5", "#262626"));
    const foreground = inputColor("--foreground", fallbackColor("--text-primary", "#1a1c1f", "#ffffff"));
    const muted = inputColor("--muted-foreground", fallbackColor("--text-secondary", "#686868", "#b4b4b4"));
    const accent = inputColor("--accent", fallbackColor("--accent-primary", "#339cff"));
    const border = inputColor("--border", fallbackColor("--border-subtle", "rgba(0, 0, 0, 0.1)", "rgba(255, 255, 255, 0.1)"));
    const accentForeground = inputColor("--accent-foreground", fallbackColor("--text-on-accent", "#ffffff"));
    const firstSeries = inputColor("--viz-series-1", fallbackColor("--accent-border", "#339cff"));
    const fallbackSeries = [firstSeries, ...nativeVisualizationSeries(formatHex(firstSeries) ?? (dark ? "#83c3ff" : "#339cff"), resolvedTheme)];
    const charts = Array.from({ length: 12 }, (_, index) => overrideColor(`--mermaid-chart-color-${index + 1}`,
      inputColor(`--viz-series-${index % 6 + 1}`, fallbackSeries[index % 6])));
    const accentBorder = overrideColor("--mermaid-node-border-color", charts[0]);
    const nodeColor = overrideColor("--mermaid-node-color", accent);
    const secondSeries = charts[1] ?? accentBorder;
    const explicit = chatTheme === undefined ? undefined : mermaidChatPalettes[chatTheme === "default" ? "blue" : chatTheme][resolvedTheme];
    const palette: { node: string; decision: string; text: string; line: string; label?: string; labelBorder?: string } = explicit ?? { node: nodeColor, decision: surface, text: accentForeground, line: accentBorder };
    return {
      fontFamily: variables?.["--font-sans"]?.trim() || getComputedStyle(document.body).fontFamily || "sans-serif",
      fontSize: variables?.["--font-size-base"]?.trim() || style.getPropertyValue("--font-ui-size").trim() || "14px",
      background: "transparent", surfaceColor: surface,
      primaryColor: nodeColor, primaryTextColor: foreground, primaryBorderColor: accentBorder,
      secondaryColor: secondary, secondaryTextColor: foreground, secondaryBorderColor: secondSeries,
      tertiaryColor: secondary, tertiaryTextColor: foreground, tertiaryBorderColor: border,
      textColor: foreground, titleColor: foreground, lineColor: muted, arrowheadColor: muted,
      mainBkg: nodeColor, nodeBkg: nodeColor, nodeBorder: accentBorder, nodeTextColor: foreground,
      clusterBkg: secondary, clusterBorder: border, edgeLabelBackground: surface,
      flowchartNodeColor: overrideColor("--mermaid-node-color", palette.node),
      flowchartNodeBorderColor: overrideColor("--mermaid-node-border-color", dark ? "rgba(255, 255, 255, 0.1)" : "rgba(0, 0, 0, 0.1)"),
      flowchartTextColor: palette.text, flowchartDecisionColor: palette.decision,
      flowchartLineColor: overrideColor("--mermaid-node-border-color", palette.line),
      flowchartEdgeLabelColor: palette.label ?? palette.decision,
      flowchartEdgeLabelBorderColor: overrideColor("--mermaid-node-border-color", palette.labelBorder ?? palette.line),
      actorBkg: nodeColor, actorBorder: accentBorder, actorTextColor: foreground, actorLineColor: muted,
      signalColor: muted, signalTextColor: foreground, labelBoxBkgColor: surface, labelBoxBorderColor: border,
      labelTextColor: foreground, loopTextColor: foreground, noteBkgColor: secondary, noteBorderColor: secondSeries, noteTextColor: foreground,
      sectionBkgColor: secondary, sectionBkgColor2: nodeColor, taskBkgColor: nodeColor, taskBorderColor: accentBorder,
      activeTaskBkgColor: nodeColor, activeTaskBorderColor: accentBorder, doneTaskBkgColor: secondary, doneTaskBorderColor: border,
      critBkgColor: secondary, critBorderColor: secondSeries, taskTextColor: foreground, taskTextOutsideColor: foreground,
      pieTitleTextColor: foreground, pieSectionTextColor: foreground, pieLegendTextColor: foreground,
      pieStrokeColor: surface, pieStrokeWidth: "2px", pieOuterStrokeColor: surface, pieOuterStrokeWidth: "2px",
      quadrant1TextFill: foreground, quadrant2TextFill: foreground, quadrant3TextFill: foreground, quadrant4TextFill: foreground,
      quadrantPointTextFill: foreground, quadrantXAxisTextFill: foreground, quadrantYAxisTextFill: foreground, quadrantTitleFill: foreground,
      ...Object.fromEntries(charts.map((value, index) => [`cScale${index}`, value])),
      ...Object.fromEntries(charts.slice(0, 8).map((value, index) => [`fillType${index}`, value])),
      ...Object.fromEntries(charts.map((value, index) => [`pie${index + 1}`, value])),
      ...Object.fromEntries(charts.slice(0, 8).map((value, index) => [`git${index}`, value])),
    };
  } finally { measuring.remove(); }
}

const mermaidFlowchartCss = (theme: MermaidThemeVariables) => `
.node text { font-size:14px; font-weight:600; letter-spacing:normal; fill:${theme.flowchartTextColor}; }
.edgeLabels text { font-size:13px; font-weight:600; letter-spacing:-0.08px; fill:${theme.flowchartTextColor}; }
.node tspan[font-weight="normal"], .edgeLabels tspan[font-weight="normal"] { font-weight:600; }
.edgeLabel .label rect { opacity:1; rx:13px; ry:13px; fill:${theme.flowchartEdgeLabelColor}; stroke:${theme.flowchartEdgeLabelBorderColor}; stroke-width:1px; }
.node rect, .node circle, .node ellipse, .node polygon, .node path { fill:${theme.flowchartNodeColor}; stroke:${theme.flowchartNodeBorderColor}; stroke-width:1px; }
.node rect { rx:16px; ry:16px; }
.mermaid-decision .label-container { fill:${theme.flowchartDecisionColor}; stroke:${theme.flowchartLineColor}; stroke-dasharray:2 2; }
.edgePaths .flowchart-link { stroke:${theme.lineColor ?? theme.flowchartLineColor}; stroke-width:1px; stroke-linecap:round; stroke-linejoin:round; }
.marker { fill:${theme.lineColor ?? theme.flowchartLineColor}; stroke:${theme.lineColor ?? theme.flowchartLineColor}; }
`;

function mermaidShadowLayout(definition: MermaidLayout): MermaidLayout {
  return { ...definition, loader: async () => {
    const layout = await definition.loader();
    return { render: async (data, svg, helpers, options) => {
      const element = svg.node();
      if (!element?.parentElement) throw new Error("Missing Mermaid render container");
      const host = element.ownerDocument.createElement("div");
      element.parentElement.append(host);
      const shadow = host.attachShadow({ mode: "open" });
      shadow.append(element);
      try {
        await layout.render(data, svg.selectAll(function () { return [this]; }), { ...helpers,
          insertMarkers(...args: Parameters<typeof helpers.insertMarkers>) {
            helpers.insertMarkers(...args);
            for (const marker of element.querySelectorAll("marker")) host.append(marker.cloneNode(true));
          },
          insertEdge(...args: Parameters<typeof helpers.insertEdge>) {
            const path = helpers.insertEdge(...args);
            for (const marker of host.querySelectorAll("marker")) {
              if (!shadow.getElementById(marker.id)) element.append(marker.cloneNode(true));
            }
            return path;
          },
        }, options);
      } finally {
        host.before(element);
        host.remove();
      }
    } };
  } };
}

function mermaidFlowchartLayout(elk: MermaidLayout): MermaidLayout {
  return { ...elk, name: "chatgpt-flowchart", loader: async () => {
    const layout = await elk.loader();
    return { render: async (data, svg, helpers, options) => {
      for (const node of data.nodes) {
        if (node.isGroup) continue;
        const shape = String(node.shape);
        if (["diamond", "diam", "decision", "question"].includes(shape)) {
          node.shape = "rect";
          node.cssClasses = `${node.cssClasses ?? ""} mermaid-decision`;
        }
        if (["rect", "squareRect", "proc", "process", "rectangle", "rounded", "roundedRect", "event"].includes(String(node.shape))) {
          node.shape = "rect";
          node.padding = 16;
          node.labelPaddingX = 36;
          node.height = Math.max(node.height ?? 0, 60);
        }
      }
      await layout.render(data, svg, { ...helpers,
        insertEdge(...args: Parameters<typeof helpers.insertEdge>) {
          const edge = args[1];
          const points: { x: number; y: number }[] = edge.points ?? [];
          const adjusted = points.map(point => ({ ...point }));
          for (const [index, neighbor, arrow] of [[0, 1, edge.arrowTypeStart], [points.length - 1, points.length - 2, edge.arrowTypeEnd]] as const) {
            const endpoint = points[index], next = points[neighbor];
            if (arrow !== "arrow_point" || !endpoint || !next) continue;
            const x = next.x - endpoint.x, y = next.y - endpoint.y, distance = Math.hypot(x, y);
            if (!distance) continue;
            const inset = Math.min(8, Math.max(0, distance / 2 - 4));
            adjusted[index] = { x: endpoint.x + x / distance * inset, y: endpoint.y + y / distance * inset };
          }
          args[1] = { ...edge, points: adjusted };
          return helpers.insertEdge(...args);
        },
        async insertEdgeLabel(...args: Parameters<typeof helpers.insertEdgeLabel>) {
          const label = await helpers.insertEdgeLabel(...args);
          const background = label.querySelector<SVGRectElement>("rect.background"), text = label.querySelector<SVGTextElement>("text");
          if (args[1].label && background && text) {
            const box = text.getBBox(), height = Math.max(26, box.height + 8), inset = (height - box.height) / 2;
            background.setAttribute("x", String(box.x - 12));
            background.setAttribute("y", String(box.y - inset));
            background.setAttribute("width", String(box.width + 24));
            background.setAttribute("height", String(height));
            background.style.removeProperty("stroke");
            const bounds = label.getBBox();
            args[1].width = bounds.width;
            args[1].height = bounds.height;
            label.parentElement?.setAttribute("transform", `translate(${-bounds.x - bounds.width / 2},${-bounds.y - bounds.height / 2})`);
          }
          return label;
        },
      }, options);
      const diagonal = 4.5 / Math.SQRT2, offset = 4 - diagonal;
      svg.selectAll('marker[id$="-pointEnd"], marker[id*="-pointEnd_"], marker[id$="-pointStart"], marker[id*="-pointStart_"]')
        .attr("viewBox", "-5 -5 10 10").attr("markerWidth", 10).attr("markerHeight", 10).attr("refX", 0).attr("refY", 0)
        .selectAll("path").style("fill", "none").style("stroke-width", "1").style("stroke-dasharray", "none").style("stroke-linecap", "round").style("stroke-linejoin", "round");
      svg.selectAll('marker[id$="-pointEnd"] path, marker[id*="-pointEnd_"] path').attr("d", `M 0 0 L 4 0 M ${offset} ${-diagonal} L 4 0 L ${offset} ${diagonal}`);
      svg.selectAll('marker[id$="-pointStart"] path, marker[id*="-pointStart_"] path').attr("d", `M 0 0 L -4 0 M ${-offset} ${-diagonal} L -4 0 L ${-offset} ${diagonal}`);
    } };
  } };
}

const mermaidLayoutLoads = new WeakMap<MermaidEngine, Promise<void>>();
let mermaidRenderQueue: Promise<unknown> = Promise.resolve();
const mermaidRenderCache = new Map<string, { source: string; promise: Promise<string | null> }>();

async function loadMermaidLayouts(engine: MermaidEngine) {
  let loading = mermaidLayoutLoads.get(engine);
  if (!loading) {
    loading = import("@mermaid-js/layout-elk").then(({ default: layouts }) => {
      const elk = layouts.find(layout => layout.name === "elk");
      if (!elk) throw new Error("Missing Mermaid ELK layout");
      engine.registerLayoutLoaders([...layouts, mermaidFlowchartLayout(elk)].map(mermaidShadowLayout));
    });
    mermaidLayoutLoads.set(engine, loading);
  }
  await loading;
}

function sanitizeMermaidThemeCss(css: string): string {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const rules: string[] = [];
  for (const rule of sheet.cssRules) {
    if (!(rule instanceof CSSStyleRule) || !/^\.node\.[\w-]+ (rect|circle|ellipse|polygon|path|text|tspan)$/.test(rule.selectorText)) continue;
    const declarations = ["fill", "stroke"].flatMap(property => {
      const value = rule.style.getPropertyValue(property);
      return /^(?:#[a-f\d]{3,8}|rgba?\([\d.%, /]+\))$/i.test(value) ? [`${property}:${value}`] : [];
    });
    if (declarations.length) rules.push(`${rule.selectorText}{${declarations.join(";")}}`);
  }
  return rules.join("\n");
}

function sanitizeMermaidSource(source: string): string | null {
  let securityOverride = false;
  const cleaned = source.replace(/%%\{[\s\S]*?\}%%/g, directive => {
    if (/["']?securityLevel["']?\s*:/i.test(directive)) { securityOverride = true; return ""; }
    const match = directive.match(/^%%\{\s*(?:init|initialize)\s*:\s*(\{[\s\S]*\})\s*\}%%$/i);
    if (!match) return "";
    try {
      const init = JSON.parse(match[1].replaceAll("'", '"'));
      if (!init || typeof init !== "object" || Array.isArray(init) || Object.keys(init).some(key => !["theme", "themeCSS", "themeVariables"].includes(key))
        || init.theme !== undefined && init.theme !== "base" || init.themeCSS !== undefined && typeof init.themeCSS !== "string") return "";
      const variables = init.themeVariables;
      if (variables !== undefined && (!variables || typeof variables !== "object" || Array.isArray(variables)
        || Object.keys(variables).some(key => key !== "sequenceNumberColor"))) return "";
      const sequenceNumberColor = variables?.sequenceNumberColor;
      if (variables !== undefined && (typeof sequenceNumberColor !== "string" || !/^#(?:[a-f0-9]{3}|(?:[a-f0-9]{2}){2,4})$/i.test(sequenceNumberColor))) return "";
      const themeCSS = typeof init.themeCSS === "string" ? sanitizeMermaidThemeCss(init.themeCSS) : "";
      if (!sequenceNumberColor && !themeCSS) return "";
      return `%%{init: ${JSON.stringify({ theme: "base", ...(sequenceNumberColor ? { themeVariables: { sequenceNumberColor } } : {}), ...(themeCSS ? { themeCSS } : {}) })}}%%`;
    } catch { return ""; }
  }).replace(/^\s*click\s+.*$/gim, "").trim();
  return securityOverride || !cleaned ? null : cleaned;
}

async function renderMermaidInStaging(engine: MermaidEngine, diagramId: string, source: string): Promise<string> {
  const staging = document.createElement("div");
  staging.inert = true;
  staging.setAttribute("aria-hidden", "true");
  staging.setAttribute("data-mermaid-render-staging", diagramId);
  Object.assign(staging.style, { position: "fixed", inset: "0", visibility: "hidden" });
  document.body.append(staging);
  const detached = new Set<Element>();
  const recordRemoved = (records: MutationRecord[]) => {
    for (const record of records) for (const node of record.removedNodes) if (node instanceof Element) detached.add(node);
  };
  const observer = new MutationObserver(recordRemoved);
  observer.observe(staging, { childList: true });
  try {
    await new Promise<void>(resolve => {
      const frame = requestAnimationFrame(() => { clearTimeout(fallback); setTimeout(resolve, 0); });
      const fallback = setTimeout(() => { cancelAnimationFrame(frame); resolve(); }, 50);
    });
    const id = document.getElementById(diagramId) ? `${diagramId}-${crypto.randomUUID()}` : diagramId;
    const result = await engine.render(id, source, staging);
    if (!result.svg) throw new Error("Invalid Mermaid SVG output");
    return result.svg;
  } finally {
    recordRemoved(observer.takeRecords());
    observer.disconnect();
    staging.remove();
    detached.add(staging);
    for (const element of detached) {
      for (const child of element.querySelectorAll("*")) child.replaceChildren();
      element.replaceChildren();
    }
  }
}

function healMermaidSource(source: string, error: unknown) {
  let healed = source;
  const location = (error as { hash?: { token?: string; loc?: { last_line?: number; last_column?: number } } })?.hash;
  if (location?.token === "CALLBACKNAME" && location.loc && Number.isInteger(location.loc.last_line) && Number.isInteger(location.loc.last_column)) {
    const uncommented = source.replace(/\r\n?/g, "\n").replace(/^\s*%%(?!{)[^\n]+\n?/gm, "").trimStart();
    if (/^(?:flowchart|graph)\b/i.test(uncommented) && !uncommented.includes("%%{")) {
      const lines = uncommented.split("\n"), lineIndex = location.loc.last_line! - 1, column = location.loc.last_column!;
      const line = lines[lineIndex];
      if (line && lineIndex >= 0 && column >= 0) {
        lines[lineIndex] = line.slice(0, column) + line.slice(column).replace(/^call[\t ]+(?=[-=]|<[=-])/, "call");
        if (lines[lineIndex] !== line) healed = lines.join("\n");
      }
    }
  }
  if (!/^\s*(?:flowchart|graph)\b/im.test(healed) || !/[()|]/.test(healed)) return healed;
  const quote = (match: string, id: string, label: string, open: string, close: string) => {
    if (!/[()|]/.test(label)) return match;
    const leading = label.match(/^\s*/)?.[0] ?? "", trailing = label.match(/\s*$/)?.[0] ?? "";
    const text = label.slice(leading.length, label.length - trailing.length);
    if (!text || text.startsWith('"') && text.endsWith('"')) return match;
    return `${id}${open}${leading}"${text.replaceAll('"', '\\"')}"${trailing}${close}`;
  };
  return healed.replace(/(\b[A-Za-z0-9_][A-Za-z0-9_.:-]*)\[([^\]\n]*)\]/g, (match, id, label) => quote(match, id, label, "[", "]"))
    .replace(/(\b[A-Za-z0-9_][A-Za-z0-9_.:-]*)\{([^}\n]*)\}/g, (match, id, label) => quote(match, id, label, "{", "}"));
}

function styleMermaidSvg(raw: string, source: string, theme: MermaidThemeVariables, resolvedTheme: ResolvedTheme, diagramId: string): string | null {
  const sanitized = sanitizeMermaidSvg(raw);
  if (!sanitized) return null;
  const svg = new DOMParser().parseFromString(sanitized, "image/svg+xml").documentElement as unknown as SVGSVGElement;
  const css = document.defaultView?.CSS;
  if (resolvedTheme === "dark" && css) {
    for (const shape of svg.querySelectorAll<SVGElement>('.node > .label-container[style*="fill"], .node > .label-container.outer-path > path[style*="fill"], .pele-node > :is(rect, circle, ellipse, polygon, path)[style*="fill"], .pele-node > g > path[style*="fill"]')) {
      const fill = shape.style.getPropertyValue("fill");
      if (!css.supports("color", fill)) continue;
      if (fill.trim().toLowerCase() !== "transparent") shape.style.setProperty("fill", `color-mix(in oklab, ${fill} 22%, ${theme.surfaceColor})`, "important");
      shape.closest(".node, .pele-node")?.querySelectorAll<SVGElement>("text, tspan").forEach(text => {
        text.style.setProperty("fill", theme.textColor, "important");
      });
    }
  }
  if (source.includes(":::") || /\bclass\s/.test(source)) {
    const known = new Set<string>();
    for (const node of svg.querySelectorAll(".node, .pele-node")) {
      for (const name of node.classList) if (Object.hasOwn(mermaidNodeClassPalettes, name)) known.add(name);
    }
    if (known.size) {
      svg.id ||= diagramId;
      const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
      style.textContent = [...known].map(name => {
        const [fill, stroke, text] = mermaidNodeClassPalettes[name][resolvedTheme === "dark" ? 1 : 0];
        const selector = `#${CSS.escape(svg.id)} :is(.node,.pele-node).${name}`;
        return `${selector} :is(rect,circle,ellipse,polygon,path):where(:not(.label *)) {fill:${fill};stroke:${stroke}}\n${selector} [fill="none"]:where(:not(.label *)) {fill:none}\n${selector} [stroke="none"]:where(:not(.label *)) {stroke:none}\n${selector} :where(text,.label,.nodeLabel) {fill:${text};color:${text}}`;
      }).join("\n");
      svg.prepend(style);
    }
  }
  return new XMLSerializer().serializeToString(svg);
}

/** TRyd.g serializes configuration and rendering together, and recovers the FIFO after errors. */
export function renderMermaidDiagram(engine: MermaidEngine, { source, diagramId, theme, resolvedTheme }: {
  source: string; diagramId: string; theme: MermaidThemeVariables; resolvedTheme: ResolvedTheme;
}): Promise<string | null> {
  const sanitizedSource = sanitizeMermaidSource(source);
  if (!sanitizedSource) return Promise.resolve(null);
  const key = `${diagramId}:${resolvedTheme}:${JSON.stringify(theme)}`;
  const cached = mermaidRenderCache.get(key);
  if (cached?.source === sanitizedSource) return cached.promise;
  const task = async () => {
    await loadMermaidLayouts(engine);
    const first = sanitizedSource.split("\n").find(line => line.trim() && !line.trim().startsWith("%%"))?.trim() ?? "";
    const flowchart = /^(?:flowchart|graph)\b/i.test(first);
    const natural = { useMaxWidth: false };
    engine.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme: "base", darkMode: resolvedTheme === "dark",
      themeVariables: theme, fontFamily: theme.fontFamily, htmlLabels: false, layout: flowchart ? "chatgpt-flowchart" : "elk",
      ...(flowchart ? { themeCSS: mermaidFlowchartCss(theme) } : {}), flowchart: { ...natural, htmlLabels: false },
      sequence: natural, gantt: natural, journey: natural, class: natural, state: natural, er: natural, pie: natural,
      quadrantChart: natural, xyChart: natural, requirement: natural, mindmap: natural, kanban: natural, timeline: natural,
      gitGraph: natural, c4: natural, sankey: natural, block: natural, packet: natural, architecture: natural, radar: natural,
    });
    let result: string;
    try { result = await renderMermaidInStaging(engine, diagramId, sanitizedSource); }
    catch (error) {
      const healed = healMermaidSource(sanitizedSource, error);
      if (healed === sanitizedSource) throw error;
      result = await renderMermaidInStaging(engine, `${diagramId}-healed`, healed);
    }
    return styleMermaidSvg(result, sanitizedSource, theme, resolvedTheme, diagramId);
  };
  const rendering = mermaidRenderQueue.then(task);
  mermaidRenderQueue = rendering.then(() => undefined, () => undefined);
  const promise = rendering.catch(() => null);
  mermaidRenderCache.delete(key);
  mermaidRenderCache.set(key, { source: sanitizedSource, promise });
  while (mermaidRenderCache.size > 50) mermaidRenderCache.delete(mermaidRenderCache.keys().next().value!);
  return promise;
}

function mermaidSvgDimensions(svg: SVGSVGElement | null): ImageDimensions | null {
  const box = svg?.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  if (!box || box.length !== 4 || !box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) return null;
  return { width: box[2], height: box[3] };
}

function mermaidSvgSnapshot(svg: SVGSVGElement | null) {
  const size = mermaidSvgDimensions(svg);
  if (!svg || !size) return null;
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(size.width));
  clone.setAttribute("height", String(size.height));
  Object.assign(clone.style, { width: `${size.width}px`, height: `${size.height}px`, maxWidth: "none", maxHeight: "none" });
  const markup = new XMLSerializer().serializeToString(clone);
  return { ...size, markup, src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}` };
}

/** M31G.I captures natural viewBox dimensions at 2x, with the current surface behind transparency. */
export async function captureMermaidPng(svg: SVGSVGElement | null, backgroundColor?: string): Promise<Blob | null> {
  try {
    await document.fonts?.ready;
    const snapshot = mermaidSvgSnapshot(svg);
    if (!snapshot) return null;
    const image = new Image();
    image.src = snapshot.src;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(2 * image.naturalWidth));
    canvas.height = Math.max(1, Math.ceil(2 * image.naturalHeight));
    const context = canvas.getContext("2d");
    if (!context) return null;
    const measuring = document.createElement("span");
    measuring.style.display = "none";
    measuring.style.backgroundColor = backgroundColor || getComputedStyle(document.documentElement).getPropertyValue("--surface-base").trim() || getComputedStyle(document.body).backgroundColor;
    document.body.append(measuring);
    try { context.fillStyle = getComputedStyle(measuring).backgroundColor; }
    finally { measuring.remove(); }
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/png");
    const bytes = Uint8Array.from(atob(data.slice(data.indexOf(",") + 1)), character => character.charCodeAt(0));
    return new Blob([bytes], { type: "image/png" });
  } catch { return null; }
}

function MermaidPreview({ svg, triggerRef, onClose, onDownload }: {
  svg: string; triggerRef: React.RefObject<HTMLButtonElement>; onClose: () => void; onDownload: (svg: SVGSVGElement | null) => Promise<boolean>;
}) {
  const { t, locale } = useI18n();
  const layout = useImageViewWindowLayout();
  const dialogRef = useFocusTrap(true, triggerRef);
  useWorkbenchFocusGuard(true);
  const contentRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [viewportSize, setViewportSize] = useState<ImageDimensions | null>(null);
  const size = useMemo(() => {
    const parsed = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement as unknown as SVGSVGElement;
    return mermaidSvgDimensions(parsed);
  }, [svg]);
  const [customZoom, setCustomZoom] = useState<number | null>(null);
  const fitZoom = computeFitZoomPercent(size, viewportSize), zoom = customZoom ?? fitZoom, ramp = computeZoomRamp(fitZoom);
  const minimum = ramp[0], maximum = ramp[ramp.length - 1];
  const pointer = useRef<{ clientX: number; clientY: number } | null>(null);
  const pointers = useRef(new Map<number, { clientX: number; clientY: number }>());
  const pan = useRef<{ pointerId: number; clientX: number; clientY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const pinch = useRef<{ distance: number; percent: number } | null>(null);
  useEscapeKey(onClose, true, dialogRef);
  useEffect(retainImagePreviewContext, []);
  useEffect(() => {
    if (!viewport) return;
    const measure = () => {
      const bounds = viewport.getBoundingClientRect(), scale = (viewport as HTMLDivElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
      setViewportSize({ width: bounds.width / scale, height: bounds.height / scale });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    measure();
    return () => observer.disconnect();
  }, [viewport]);
  const zoomAt = (percent: number, point?: { clientX: number; clientY: number }) => {
    const content = contentRef.current;
    if (!viewport || !content) { setCustomZoom(percent); return; }
    const bounds = viewport.getBoundingClientRect(), before = content.getBoundingClientRect();
    const anchor = point ?? { clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2 };
    const unit = (value: number) => Math.max(0, Math.min(1, value));
    const x = before.width ? unit((anchor.clientX - before.left) / before.width) : .5;
    const y = before.height ? unit((anchor.clientY - before.top) / before.height) : .5;
    flushSync(() => setCustomZoom(percent));
    if (!viewport.isConnected || !content.isConnected) return;
    const after = content.getBoundingClientRect();
    const windowZoom = (viewport as HTMLDivElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
    viewport.scrollLeft += (after.left + after.width * x - anchor.clientX) / windowZoom;
    viewport.scrollTop += (after.top + after.height * y - anchor.clientY) / windowZoom;
  };
  const stepZoom = (delta: number) => {
    if (zoom === null) return;
    const next = delta > 0 ? ramp.find(value => value > zoom) ?? maximum : [...ramp].reverse().find(value => value < zoom) ?? minimum;
    zoomAt(next);
  };
  const resetZoom = () => {
    setCustomZoom(null);
    if (viewport) { viewport.scrollLeft = 0; viewport.scrollTop = 0; }
  };
  const zoomCommand = (command: ImagePreviewZoomCommand) => {
    if (command.type === "step-zoom") stepZoom(command.delta);
    else resetZoom();
  };
  const commandRef = useRef(zoomCommand);
  commandRef.current = zoomCommand;
  useEffect(() => registerImagePreviewZoomHandler(command => commandRef.current(command)), []);
  useEffect(() => {
    if (!viewport || zoom === null) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * 800 : event.deltaY;
      const next = Math.max(minimum, Math.min(maximum, zoom * Math.exp(-delta / 200)));
      if (next !== zoom) zoomAt(next, wheelZoomPoint(event, pointer.current, viewport.getBoundingClientRect()));
    };
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => viewport.removeEventListener("wheel", wheel);
  });
  const releasePointer = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch") return;
    pointers.current.delete(event.pointerId);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (!pointers.current.size) { pan.current = null; pinch.current = null; return; }
    const remaining = pointers.current.entries().next().value;
    if (pointers.current.size === 1 && remaining) {
      const [pointerId, point] = remaining;
      pan.current = viewport ? { pointerId, ...point, scrollLeft: viewport.scrollLeft, scrollTop: viewport.scrollTop } : null;
      pinch.current = null;
      return;
    }
    pan.current = null;
    const pair = pinchPoints(pointers.current);
    pinch.current = pair && zoom !== null ? { distance: pair.distance, percent: zoom } : null;
  };
  return createPortal(<div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t("图表预览")} tabIndex={-1}
    className="mc-image-view-dialog md-mermaid-preview" data-presentation="classic" data-markdown-copy="exclude"
    data-windows-electron={layout.windowsElectron || undefined} style={{ "--codex-window-zoom": layout.windowZoom } as React.CSSProperties}
    onClick={event => event.stopPropagation()} onAuxClick={event => event.stopPropagation()}
    onPointerDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="mc-image-view-dialog-frame" data-right-window-controls={layout.rightWindowControls || undefined}
      onPointerDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="mc-image-view-dialog-actions">
        <Tip content={t("下载图像")}><button type="button" className="mc-image-view-dialog-control" aria-label={t("下载图像")}
          onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
          onClick={event => { event.stopPropagation(); void onDownload(contentRef.current?.querySelector("svg") ?? null); }}><ImageViewDownloadIcon size={16} /></button></Tip>
        <button type="button" className="mc-image-view-dialog-control" aria-label={t("关闭图表预览")}
          onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
          onClick={event => { event.stopPropagation(); onClose(); }}><ImageViewCloseIcon size={18} /></button>
      </div>
      <div className="md-mermaid-preview-card">
        <div ref={setViewport} className="mc-image-view-dialog-viewport" data-testid="mermaid-preview-viewport"
          onPointerDownCapture={event => {
            pointer.current = { clientX: event.clientX, clientY: event.clientY };
            if (event.pointerType !== "touch") return;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            pointers.current.set(event.pointerId, pointer.current);
            if (pointers.current.size === 1 && viewport) { pan.current = { pointerId: event.pointerId, ...pointer.current, scrollLeft: viewport.scrollLeft, scrollTop: viewport.scrollTop }; return; }
            pan.current = null;
            const pair = pinchPoints(pointers.current);
            pinch.current = pair && zoom !== null ? { distance: pair.distance, percent: zoom } : null;
          }}
          onPointerMoveCapture={event => {
            pointer.current = { clientX: event.clientX, clientY: event.clientY };
            if (event.pointerType !== "touch" || !pointers.current.has(event.pointerId)) return;
            pointers.current.set(event.pointerId, pointer.current);
            if (pointers.current.size > 1) {
              event.preventDefault(); event.stopPropagation(); pan.current = null;
              const pair = pinchPoints(pointers.current), start = pinch.current;
              if (pair && start) zoomAt(Math.max(minimum, Math.min(maximum, start.percent * pair.distance / start.distance)), pair);
            } else if (viewport && pan.current?.pointerId === event.pointerId) {
              event.preventDefault(); event.stopPropagation();
              viewport.scrollLeft = pan.current.scrollLeft - (event.clientX - pan.current.clientX);
              viewport.scrollTop = pan.current.scrollTop - (event.clientY - pan.current.clientY);
            }
          }} onPointerUpCapture={releasePointer} onPointerCancelCapture={releasePointer}>
          <div ref={contentRef} className="md-mermaid-preview-svg" data-zoom-percent={zoom ?? undefined}
            style={size && zoom !== null ? { width: size.width * zoom / 100, height: size.height * zoom / 100 } : undefined}
            dangerouslySetInnerHTML={{ __html: svg }} />
        </div>
      </div>
      <div className="mc-image-view-dialog-bottom"><div className="mc-image-view-dialog-zoom">
        <button type="button" className="mc-image-view-dialog-zoom-button" aria-label={t("缩小图像")}
          disabled={zoom === null || zoom <= minimum} onClick={() => stepZoom(-1)}><ImageViewMinusIcon size={16} /></button>
        <div className="mc-image-view-dialog-zoom-value"><span>
          {zoom === null ? null : new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(zoom / 100)}</span></div>
        <button type="button" className="mc-image-view-dialog-zoom-button" aria-label={t("放大图像")}
          disabled={zoom === null || zoom >= maximum} onClick={() => stepZoom(1)}><ImageViewPlusIcon size={16} /></button>
      </div></div>
    </div>
  </div>, document.body);
}

const MermaidBlock = ({ chart, resolvedTheme, isCodeFenceOpen = false, allowWideBlocks = false }: {
  chart: string; resolvedTheme: ResolvedTheme; isCodeFenceOpen?: boolean; allowWideBlocks?: boolean;
}) => {
  const { t } = useI18n();
  const appearance = useAppStore(state => state.appearanceThemes[resolvedTheme]);
  const colors = useAppStore(state => state.appearanceColors[resolvedTheme]);
  const textScale = useAppStore(state => state.textScale);
  const pointerCursors = useAppStore(state => state.pointerCursors);
  const reactId = useId(), renderId = `md-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const ref = useRef<HTMLDivElement>(null), optionsRef = useRef<HTMLButtonElement>(null), expandRef = useRef<HTMLButtonElement>(null);
  const [outcome, setOutcome] = useState<{ source: string; svg: string | null; background: string } | null>(null);
  const [menu, setMenu] = useState(false), [preview, setPreview] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const source = chart.trim();
  const settled = !isCodeFenceOpen && outcome?.source === source;
  const svg = settled ? outcome.svg : null;
  const displayedSvg = useMemo(() => {
    if (!svg) return "";
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    const element = doc.documentElement as unknown as SVGSVGElement;
    element.setAttribute("role", "img");
    element.setAttribute("aria-label", t("Mermaid 图表"));
    element.setAttribute("dir", "ltr");
    const size = mermaidSvgDimensions(element);
    if (size) Object.assign(element.style, { width: `${size.width}px`, maxWidth: "100%", height: "auto" });
    return new XMLSerializer().serializeToString(element);
  }, [svg, t]);
  useEffect(() => {
    let cancelled = false;
    setOutcome(null);
    setPreview(null);
    setMenu(false);
    setShowSource(false);
    if (!isCodeFenceOpen) {
      const native = resolveOrdinaryVisualizationAppearance({ variant: resolvedTheme, colors, selection: appearance, textScale, pointerCursors });
      const variables = nativeVisualizationStyleVariables(native.appearance, { variant: "inline" });
      const theme = mermaidThemeVariables(resolvedTheme, undefined, variables);
      import("mermaid").then(module => renderMermaidDiagram(module.default, { source, diagramId: renderId, theme, resolvedTheme }))
        .then(rendered => { if (!cancelled) setOutcome({ source, svg: rendered, background: theme.surfaceColor }); })
        .catch(() => { if (!cancelled) setOutcome({ source, svg: null, background: theme.surfaceColor }); });
    }
    return () => { cancelled = true; };
  }, [source, renderId, isCodeFenceOpen, resolvedTheme, appearance, colors, textScale, pointerCursors]);
  const download = useCallback(async (element: SVGSVGElement | null) => {
    try {
      const png = await captureMermaidPng(element, outcome?.background);
      if (!png) throw new Error("Preview is not ready for export");
      return await saveBlobFile(png, "mermaid-diagram.png");
    } catch { pushToast(t("无法下载预览"), "error"); return false; }
  }, [t, outcome?.background]);
  const expand = async () => {
    try {
      await document.fonts?.ready;
      const snapshot = mermaidSvgSnapshot(ref.current?.querySelector(".md-mermaid-svg > svg") ?? null);
      if (snapshot) setPreview(snapshot.markup);
    } catch { pushToast(t("无法打开图表预览"), "error"); }
  };
  const toggleOptions = () => setMenu(previous => !previous);
  return <div className={`md-mermaid-block${allowWideBlocks ? " md-mermaid-wide-block" : ""}`}
    data-markdown-copy={isCodeFenceOpen ? "exclude" : "code-block"}
    data-markdown-copy-text={isCodeFenceOpen ? undefined : `\`\`\`mermaid\n${chart}\n\`\`\``}
    data-wide-markdown-block={allowWideBlocks ? "true" : undefined}>
    <div ref={ref} className="md-mermaid" data-testid="md-mermaid" tabIndex={-1} dir="ltr">
      {!settled ? isCodeFenceOpen
        ? <div className="md-mermaid-streaming" data-mermaid-streaming role="status">{t("正在加载图表")}</div>
        : <div className="md-mermaid-skeleton" aria-hidden="true" />
        : svg
          ? showSource
            ? <>
                <div className="md-mermaid-source-bar" data-testid="md-mermaid-source-bar" data-markdown-copy="exclude">
                  <button type="button" className="md-mermaid-source-toggle" onClick={() => setShowSource(false)}>
                    {t("mermaid.showDiagram")}
                  </button>
                </div>
                <CodeBlockFrame text={chart} language="mermaid"><PlainCodeBlock text={chart} /></CodeBlockFrame>
              </>
            : <div className="md-mermaid-svg" dangerouslySetInnerHTML={{ __html: displayedSvg }} />
          : <CodeBlockFrame text={chart} language="mermaid"><PlainCodeBlock text={chart} /></CodeBlockFrame>}
      {settled && Boolean(svg) && !showSource && <div className="md-mermaid-controls" data-markdown-copy="exclude" data-visible={Boolean(menu || preview) || undefined}
        onPointerDown={event => event.stopPropagation()}>
        <Tip content={t("图表选项")} delayDuration={250}><button ref={optionsRef} type="button" className="md-mermaid-action"
          aria-label={t("图表选项")} aria-haspopup="menu" aria-expanded={menu} data-state={menu ? "open" : "closed"}
          onClick={toggleOptions} onKeyDown={event => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setMenu(true); } }}>
          <span className="mc-visualization-icon-compact" aria-hidden="true"><MoreHorizontal size={16} aria-hidden="true" /></span>
          <span className="mc-visualization-icon-leading" aria-hidden="true"><MoreHorizontal size={20} aria-hidden="true" /></span></button></Tip>
        <Tip content={t("展开图表")} delayDuration={250}><button ref={expandRef} type="button" className="md-mermaid-action" aria-label={t("展开图表")}
          aria-haspopup="dialog" aria-expanded={Boolean(preview)} onClick={() => void expand()}><VisualizationExpandIcon /></button></Tip>
      </div>}
    </div>
    {menu && optionsRef.current && <ContextMenu anchor={optionsRef.current} returnFocusTo={optionsRef.current} position={{ x: 0, y: 0 }} side="bottom" align="end" focusFirst
      ariaLabel={t("图表选项")} className="md-mermaid-menu" style={{ minWidth: 160 }} onClose={() => setMenu(false)} items={[
        { label: t("mermaid.showSource"), icon: <ResourceCodeIcon size={16} />, onClick: () => { setShowSource(true); } },
        { label: t("复制为代码"), icon: <LatexShowSourceIcon />, onClick: () => { void copyText(chart, t("代码")); } },
        { label: t("下载图像"), icon: <ImageViewDownloadIcon size={16} />, onClick: () => { void download(ref.current?.querySelector(".md-mermaid-svg > svg") ?? null); } },
      ]} />}
    {preview && <MermaidPreview svg={preview} triggerRef={expandRef} onClose={() => setPreview(null)} onDownload={download} />}
  </div>;
};

// Hoisted component overrides: stable reference, no re-creation per render.
const useResolvedTheme = () => {
  return useAppStore((s) => s.resolvedTheme);
};

const parsePositiveInt = (value: string | null | undefined): number | undefined => {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

const isLoopbackHttpUrl = (url: URL): boolean =>
  url.protocol === "http:" || url.protocol === "https:"
    ? /^(?:127\.0\.0\.1|localhost|\[::1\])$/i.test(url.hostname)
    : false;

const isLocalFrontendUrl = (url: URL): boolean =>
  isLoopbackHttpUrl(url)
  && /^(?:127\.0\.0\.1|localhost|\[::1\])$/i.test(window.location.hostname)
  && url.protocol === window.location.protocol
  && url.port === window.location.port;

const textFromReactNode = (children: React.ReactNode): string => {
  const pieces: string[] = [];
  const visit = (node: React.ReactNode): void => {
    Children.forEach(node, (child) => {
      if (typeof child === "string" || typeof child === "number") {
        pieces.push(String(child));
        return;
      }
      if (isValidElement<{ children?: React.ReactNode }>(child)) {
        visit(child.props.children);
      }
    });
  };
  visit(children);
  return pieces.join("").trim();
};

const normalizePathLexically = (value: string): string => {
  const normalized = normalizeWorkspacePath(value);
  const driveMatch = /^([A-Za-z]:)(?:\/(.*))?$/.exec(normalized);
  const prefix = driveMatch
    ? `${driveMatch[1]}/`
    : normalized.startsWith("//")
      ? "//"
      : normalized.startsWith("/")
        ? "/"
        : "";
  const body = driveMatch
    ? driveMatch[2] ?? ""
    : normalized.slice(prefix.length);
  const segments: string[] = [];
  for (const segment of body.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!prefix) {
        segments.push(segment);
      }
      continue;
    }
    segments.push(segment);
  }
  return `${prefix}${segments.join("/")}`.replace(/\/+$/, "") || prefix;
};

const pathWithinWorkspace = (path: string, workspaceRoot: string): boolean => {
  const root = normalizePathLexically(workspaceRoot);
  const target = normalizePathLexically(path);
  return workspacePathWithin(target, root);
};

const absoluteWorkspacePath = (path: string, workspaceRoot: string): string | null => {
  const normalized = normalizeSlashes(path).replace(/^\.\/+/, "");
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/")) {
    const absolute = normalizePathLexically(normalized);
    return pathWithinWorkspace(absolute, workspaceRoot) ? absolute : null;
  }
  if (!isWorkspaceRelativeEditorPath(normalized)) return null;
  const root = normalizePathLexically(workspaceRoot);
  return root ? `${root}/${normalized}` : null;
};

const workspaceRelativePath = (path: string, workspaceRoot: string): string | null => {
  const root = normalizePathLexically(workspaceRoot);
  const target = normalizePathLexically(path);
  if (!root || !pathWithinWorkspace(target, root)) return null;
  if (workspacePathsEqual(target, root)) return ".";
  return target.slice(root.length).replace(/^\/+/, "");
};

const isWorkspaceRawResourceUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url, window.location.href);
    return parsed.origin === new URL(apiBase()).origin
      && parsed.pathname === "/api/workspace/raw"
      && parsed.searchParams.has("path");
  } catch {
    return false;
  }
};

// Klk8.zj decodes the URI path after removing link decorations. A literal
// percent in an otherwise valid filename retains the original path.
const decodeMarkdownFilePath = (value: string): string => {
  try { return decodeURIComponent(value); } catch { return value; }
};

const workspacePathFromHref = (
  href: string,
  options: { allowLineTarget?: boolean; allowExternalDeliverable?: boolean; workspaceRoot?: string; documentDirectory?: string; decodedPath?: boolean } = {},
): string | null => {
  const trimmed = href.trim();
  if (!trimmed) return null;
  const workingDirectory = options.workspaceRoot ?? String(useAppStore.getState().workingDirectory || "");
  let candidate = "";
  let fromLocalFrontend = false;
  if (options.decodedPath) {
    candidate = trimmed;
  } else if (isWorkspaceRawResourceUrl(trimmed)) {
    candidate = new URL(trimmed, window.location.href).searchParams.get("path") || "";
  } else if (trimmed.startsWith("minicode-local-file:")) {
    try {
      candidate = decodeURIComponent(trimmed.slice("minicode-local-file:".length));
    } catch {
      return null;
    }
  } else if (trimmed.startsWith("file://")) {
    try {
      const parsed = new URL(trimmed);
      candidate = decodeMarkdownFilePath(parsed.pathname).replace(/^\/([A-Za-z]:\/)/, "$1");
    } catch {
      return null;
    }
  } else if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!isLocalFrontendUrl(parsed)) return null;
      const decodedPath = decodeMarkdownFilePath(parsed.pathname).replace(/^\/([A-Za-z]:\/)/, "$1");
      candidate = decodedPath;
      fromLocalFrontend = true;
    } catch {
      return null;
    }
  } else {
    candidate = decodeMarkdownFilePath(stripFileRefDecorations(trimmed, options.allowLineTarget));
    fromLocalFrontend = trimmed.startsWith("/") && !trimmed.startsWith("//");
    if (fromLocalFrontend) candidate = candidate.replace(/^\/([A-Za-z]:[\/\\])/, "$1");
  }

  candidate = normalizeSlashes(candidate).replace(/^\.\/+/, "");
  if (
    fromLocalFrontend
    && candidate.startsWith("/")
    && !/^\/[A-Za-z]:\//.test(candidate)
    && isWindowsLikeWorkspacePath(workingDirectory)
  ) {
    candidate = candidate.replace(/^\/+/, "");
  }
  const safetyPath = options.allowLineTarget
    ? parseEditorPathTarget(candidate)?.path ?? candidate
    : candidate;
  if (/^[A-Za-z]:\//.test(safetyPath) || safetyPath.startsWith("/")) {
    return pathWithinWorkspace(safetyPath, workingDirectory)
      || (options.allowExternalDeliverable && externalDeliverablePathPattern.test(safetyPath))
      ? candidate
      : null;
  }
  // A document rendered from inside the workspace resolves relative links,
  // parent segments included, against its own directory rather than the
  // browsing root; the workspace root still bounds the result.
  const documentDirectory = options.documentDirectory ? absoluteWorkspacePath(options.documentDirectory, workingDirectory) : null;
  if (documentDirectory && isDocumentRelativePath(safetyPath)) {
    const resolved = normalizePathLexically(`${documentDirectory}/${candidate}`);
    return pathWithinWorkspace(resolved, workingDirectory) ? `${resolved}${candidate.endsWith("/") ? "/" : ""}` : null;
  }
  if (!isWorkspaceRelativeEditorPath(safetyPath)) return null;
  return candidate;
};

/** End resources share one card block; prose and embedded images keep their links. */
export function projectStandaloneFileResources(content: string, paths: string[], workspaceRoot: string): {
  markdown: string;
  inlineFileKeys: Set<string>;
} {
  const inlineFileKeys = new Set<string>();
  if (!content || paths.length === 0) return { markdown: content, inlineFileKeys };
  const fileKeys = new Set(paths.map(path => workspaceFilePathComparisonKey(path, workspaceRoot)));
  const tree: MarkdownNode = fromMarkdown(content);
  const definitions = new Map((tree.children ?? []).filter(node => node.type === "definition")
    .map(node => [node.identifier, node.url]));
  const fileKey = (node: MarkdownNode): string | null => {
    const href = node.url ?? (node.identifier ? definitions.get(node.identifier) : undefined);
    if (!href || fileLocationLabelPattern.test(href)) return null;
    const path = workspacePathFromHref(href, { workspaceRoot, allowExternalDeliverable: true });
    if (!path) return null;
    const key = workspaceFilePathComparisonKey(path, workspaceRoot);
    return fileKeys.has(key) ? key : null;
  };
  const collectInlineFiles = (node: MarkdownNode): void => {
    if (["link", "linkReference", "image", "imageReference"].includes(node.type ?? "")) {
      const key = fileKey(node);
      if (key) inlineFileKeys.add(key);
    }
    node.children?.forEach(collectInlineFiles);
  };
  const removed: Array<[number, number]> = [];
  for (const node of tree.children ?? []) {
    const links = (node.children ?? []).filter(child => !(child.type === "text" && !child.value?.trim()) && child.type !== "break");
    if (node.type === "paragraph" && links.length > 0
      && links.every(link => (link.type === "link" || link.type === "linkReference") && fileKey(link))) {
      removed.push([node.position!.start.offset!, node.position!.end.offset!]);
    } else {
      collectInlineFiles(node);
    }
  }
  let markdown = content;
  for (const [start, end] of removed.reverse()) markdown = markdown.slice(0, start) + markdown.slice(end);
  return { markdown, inlineFileKeys };
}

const localImageWithinWorkspace = (url: string, workspaceRoot?: string, conversationId?: string, fileOwner?: WorkspaceFileOwner, documentDirectory?: string): { path: string; src: string } | null => {
  if (isWorkspaceRawResourceUrl(url)) {
    try {
      const path = workspacePathFromHref(url, { workspaceRoot, documentDirectory });
      return path ? { path, src: url } : null;
    } catch {
      return null;
    }
  }
  if (!isLocalImageUrl(url) && !(documentDirectory && isDocumentRelativePath(url))) return null;
  const workingDirectory = workspaceRoot ?? String(useAppStore.getState().workingDirectory || "");
  const candidate = workspacePathFromHref(url, { workspaceRoot, documentDirectory });
  if (!candidate) return null;
  const absolutePath = absoluteWorkspacePath(candidate, workingDirectory);
  if (!absolutePath) return null;
  const relativePath = workspaceRelativePath(absolutePath, workingDirectory);
  if (relativePath && fileOwner) {
    const absolute = workspaceFileAbsolutePath({ ...fileOwner, browserRoot: workingDirectory }, relativePath);
    const path = workspaceRequestPath(absolute, fileOwner.browserRoot);
    if (fileOwner.conversationId) {
      return { path: relativePath, src: getWebSocket()?.sessionId ? conversationBrowserRawUrl({
        conversationId: fileOwner.conversationId, executionCwd: fileOwner.executionCwd, environmentId: fileOwner.environmentId,
      }, path) : "" };
    }
    return { path: relativePath, src: workspaceRawResourceUrlWithToken(path, fileOwner.browserRoot, undefined, null) };
  }
  const owner = workspaceRequestOwner();
  return relativePath
    ? { path: relativePath, src: workspaceRawResourceUrlWithToken(relativePath, workingDirectory, undefined,
        owner ? { ...owner, conversation_id: conversationId || owner.conversation_id } : undefined) }
    : null;
};

const workspaceFileTargetFromHref = (href: string, workspaceRoot?: string, documentDirectory?: string): EditorTarget | null => {
  const reference = promptFileReference(href, "")?.reference;
  const candidate = workspacePathFromHref(href, { allowLineTarget: true, workspaceRoot, documentDirectory });
  const target = candidate ? parseEditorPathTarget(candidate) : null;
  if (target) return reference ? { ...reference, ...target,
    line: reference.line ?? target.line, column: reference.column ?? target.column } : target;
  if (!reference) return null;
  // Resolve only the decoded path through the existing workspace owner; keep
  // the native fragment and full range separate from that filesystem path.
  const path = workspacePathFromHref(reference.path, { workspaceRoot, documentDirectory, decodedPath: true });
  return path && isEditorTarget(path, reference.line) ? { ...reference, path } : null;
};

const workspaceGenericFileTargetFromHref = (href: string, workspaceRoot?: string, documentDirectory?: string): FileTarget | null => {
  const candidate = workspacePathFromHref(href, { allowExternalDeliverable: true, workspaceRoot, documentDirectory });
  if (!candidate || candidate.endsWith("/") || isCodeFilePath(candidate)) return null;
  return { path: candidate };
};

const actionFilePathFromHref = (href: string, workspaceRoot?: string, documentDirectory?: string): string | null => {
  const candidate = workspacePathFromHref(href, { workspaceRoot, documentDirectory });
  const match = candidate && /^(?:下载[\\/])?打开《([^《》]+)》$/u.exec(candidate);
  return match?.[1] ?? null;
};

const workspaceFolderTargetFromHref = (href: string, workspaceRoot?: string, documentDirectory?: string): FolderTarget | null => {
  const candidate = workspacePathFromHref(href, { workspaceRoot, documentDirectory });
  if (!candidate?.endsWith("/")) return null;
  return { path: candidate.replace(/[\\/]+$/, "") };
};

const editorTargetFromHref = (href: string, workspaceRoot?: string, documentDirectory?: string): EditorTarget | null => {
  if (href.startsWith("minicode-file-ref:")) {
    const params = new URLSearchParams(href.slice("minicode-file-ref:".length));
    const path = params.get("path")?.trim();
    if (!path) return null;
    const candidate = workspacePathFromHref(path, { allowLineTarget: true, workspaceRoot, documentDirectory, decodedPath: true });
    const line = parsePositiveInt(params.get("line"));
    if (!candidate) return null;
    const targetPath = parseEditorPathTarget(candidate)?.path ?? candidate;
    if (!isEditorTarget(targetPath, line)) return null;
    return {
      path: targetPath,
      line,
      column: parsePositiveInt(params.get("column")),
    };
  }
  const workspaceTarget = workspaceFileTargetFromHref(href, workspaceRoot, documentDirectory);
  if (workspaceTarget) return workspaceTarget;
  if (href.startsWith("file://")) {
    return null;
  }
  if (/^[A-Za-z]:[/\\]|^\/[^/]/.test(href)) {
    return null;
  }
  return null;
};

const fileChipClassName = "md-file-chip";

type FileReferenceGesture = React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>;

// S1CS.Bh/ex → TxRk.q3 keeps the icon and label in the surrounding inline flow.
function InlineFileReference({ children, filename, extension, label, title, disabled = false, folder = false, onOpen }: {
  children: React.ReactNode;
  filename: string;
  extension: string;
  label: string;
  title: string;
  disabled?: boolean;
  folder?: boolean;
  onOpen: (event: FileReferenceGesture) => void;
}) {
  const spacePressed = useRef(false);
  const open = (event: FileReferenceGesture) => { if (!disabled) onOpen(event); };
  return <span role="button" tabIndex={disabled ? -1 : 0} aria-disabled={disabled || undefined} aria-label={label} title={title}
    className={`${fileChipClassName} md-inline-file-link${folder ? " md-folder-chip" : ""}`}
    data-file-reference="" data-markdown-copy-text={label} data-presentation="link" data-ext={extension || "file"}
    data-kind={folder ? "folder" : undefined} data-disabled={disabled ? "" : undefined}
    data-inline-mention-interactive={disabled ? undefined : ""}
    onAuxClick={event => { if (event.button === 1) open(event); }}
    onClick={event => {
      if (event.detail > 0 && event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false) { event.preventDefault(); return; }
      open(event);
    }}
    onKeyDown={event => {
      if (event.key === "Enter") { event.preventDefault(); open(event); return; }
      if (event.key === " ") { event.preventDefault(); if (!event.repeat && !disabled) spacePressed.current = true; }
    }}
    onKeyUp={event => {
      if (event.key !== " ") return;
      const pressed = spacePressed.current;
      spacePressed.current = false;
      event.preventDefault();
      if (pressed) open(event);
    }} onBlur={() => { spacePressed.current = false; }}>
    <span className="md-inline-file-mention" data-layout="inline-flow" data-underline-on-hover={disabled ? undefined : ""}>
      <span className={`md-inline-file-icon-container${folder ? " md-folder-chip-icon" : ""}`} aria-hidden="true">
        {userAttachmentFileIcon(filename, { size: 16, className: "md-file-link-icon" })}
      </span>
      <span className="md-file-chip-label">{children}</span>
    </span>
  </span>;
}

const fileExtensionFromPath = (value: string): string => {
  const clean = value.trim().replace(/[\\/]+$/, "");
  const base = clean.split(/[\\/]/).pop() ?? "";
  const match = /\.([^.:\s]+)(?::\d+(?::\d+|[-–—]\d+)?)?$/i.exec(base);
  return match?.[1]?.toLowerCase() ?? "";
};

const displayPathParts = (value: string): { directory: string; name: string } => {
  const normalized = normalizeSlashes(value).replace(/^\.\/+/g, "");
  const index = normalized.lastIndexOf("/");
  if (index < 0) return { directory: "", name: normalized };
  return {
    directory: normalized.slice(0, index + 1),
    name: normalized.slice(index + 1),
  };
};

const splitFileLabelMeta = (value: string): { fileName: string; meta: string; separator: string } => {
  const trimmed = value.trim();
  const lineLabel = /^(.+\.[^\s()]+)(\s+)(\(lines?\s+\d+(?::\d+|[-–—]\d+)?\))$/i.exec(trimmed);
  if (lineLabel) return { fileName: lineLabel[1], meta: lineLabel[3], separator: lineLabel[2] };
  const locationLabel = fileLocationLabelPattern.exec(trimmed);
  if (locationLabel) return { fileName: locationLabel[1], meta: locationLabel[2], separator: "" };
  return { fileName: value, meta: "", separator: "" };
};

// zkHm.V resolves a chat link against its supplied cwd. A projectless
// conversation's broader Files root only applies when requesting the bytes.
const absoluteReferencePath = (path: string, workspaceRoot: string): string =>
  workspaceFileAbsolutePath({ browserRoot: workspaceRoot }, path);

type MessageResourceScope = { workspaceRoot?: string; documentDirectory?: string; conversationId?: string; turnId?: string; sourceThreadId?: string; knownFilePaths?: string[]; fileOwner?: WorkspaceFileOwner; openFileLinksInSidePanel?: boolean; allowPlayableMedia?: boolean };

const filePreviewScope = (workspaceRoot: string, conversationId: string | undefined, fileOwner: WorkspaceFileOwner | undefined) =>
  fileOwner ? { fileOwner, pathRoot: workspaceRoot } : { workspaceRoot, conversationId };

// Implicit file references need successful tool evidence. Explicit Markdown
// targets retain their exact meaning; ambiguous short names remain ordinary text.
function knownFileTarget<T extends FileTarget>(target: T | null, scope: MessageResourceScope, requireKnown = false): T | null {
  if (!target) return null;
  if (!scope.knownFilePaths?.length) return requireKnown ? null : target;
  const root = scope.workspaceRoot ?? useAppStore.getState().workingDirectory;
  const referenceKey = workspaceFilePathComparisonKey(target.path, root);
  const suffix = normalizeWorkspacePath(target.path);
  const suffixKey = isWindowsLikeWorkspacePath(root) ? suffix.toLowerCase() : suffix;
  const canMatchSuffix = isWorkspaceRelativeEditorPath(target.path);
  const matches = new Map<string, string>();
  for (const path of scope.knownFilePaths) {
    const candidate = normalizeWorkspacePath(path);
    const key = workspaceFilePathComparisonKey(candidate, root);
    if (key === referenceKey) return { ...target, path: candidate };
    if (canMatchSuffix && key.endsWith(`/${suffixKey}`)) matches.set(key, candidate);
  }
  if (matches.size > 1) return null;
  return matches.size === 1 ? { ...target, path: [...matches.values()][0] } : requireKnown ? null : target;
}

let cachedChipOpenTargetsApi: unknown = null;
let cachedChipOpenTargets: DesktopPreferenceTargets | null = null;
let cachedChipOpenTargetsPromise: Promise<DesktopPreferenceTargets | null> | null = null;

function useChipOpenTargets(): DesktopPreferenceTargets["fileOpenTargets"] {
  const api = desktop();
  const canQuery = Boolean(api && !runtime()?.remoteHost && typeof api.preferences?.getTargets === "function");
  const [targets, setTargets] = useState<DesktopPreferenceTargets | null>(() => (
    canQuery && cachedChipOpenTargetsApi === api ? cachedChipOpenTargets : null
  ));
  useEffect(() => {
    if (!canQuery || !api) {
      setTargets(null);
      return;
    }
    let active = true;
    if (cachedChipOpenTargetsApi !== api) {
      cachedChipOpenTargetsApi = api;
      cachedChipOpenTargets = null;
      cachedChipOpenTargetsPromise = api.preferences.getTargets()
        .then((value) => {
          if (cachedChipOpenTargetsApi === api) cachedChipOpenTargets = value;
          return value;
        })
        .catch(() => null);
    }
    if (cachedChipOpenTargets) {
      setTargets(cachedChipOpenTargets);
    } else {
      void cachedChipOpenTargetsPromise?.then((value) => {
        if (active && value) setTargets(value);
      });
    }
    return () => { active = false; };
  }, [api, canQuery]);
  if (!canQuery || !targets) return [];
  return targets.fileOpenTargets.filter((item) => !item.hidden && item.id !== "minicode" && item.kind !== "fileManager");
}

async function readChipFileBlob(
  absolutePath: string,
  workingDirectory: string,
  conversationId?: string,
  fileOwner?: WorkspaceFileOwner,
): Promise<Blob> {
  const owner = fileOwner ?? fileWorkspaceOwner(useAppStore.getState(), conversationId ?? null, workingDirectory || undefined);
  return await readFileWorkspaceOriginal(owner, absolutePath);
}

const FileReferenceChip = ({ target, children, workspaceRoot, conversationId, fileOwner, openFileLinksInSidePanel, tooltipText, presentation = "link" }: { target: EditorTarget; children: React.ReactNode; tooltipText?: string; presentation?: "link" | "code" } & MessageResourceScope) => {
  const { t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.workingDirectory);
  const workingDirectory = workspaceRoot ?? activeWorkspace;
  const opensInPreview = openFileLinksInSidePanel || Boolean(fileOwner) || workspaceRoot !== undefined && !workspacePathsEqual(workspaceRoot, activeWorkspace);
  const label = textFromReactNode(children) || target.path;
  const { directory, name } = displayPathParts(label);
  const { fileName, meta, separator } = splitFileLabelMeta(name);
  const titlePath = absoluteReferencePath(target.path, workingDirectory);
  const extension = fileExtensionFromPath(target.path) || fileExtensionFromPath(label);
  const externalTargets = useChipOpenTargets();
  const openInEditor = () => {
    if (openFileLinksInSidePanel || fileOwner || workingDirectory && !workspacePathsEqual(workingDirectory, useAppStore.getState().workingDirectory)) {
      openWorkspaceFilePreview({ ...target, name: fileName, ...filePreviewScope(workingDirectory, conversationId, fileOwner) });
    } else {
      useAppStore.getState().openEditorFile(target.path, undefined, {
        line: target.line, column: target.column, endLine: target.endLine, endColumn: target.endColumn,
      });
    }
  };
  const openFile = (event: FileReferenceGesture) => {
    if (openFileLinksInSidePanel) {
      openWorkspaceFileLink({ ...target, name: fileName, ...filePreviewScope(workingDirectory, conversationId, fileOwner) }, event,
      openInEditor);
      return;
    }
    if (isDesktop()) void openPreferredFile(fileOwner ? titlePath : target.path, fileOwner?.executionCwd ?? workingDirectory,
      target.line, openInEditor, { column: target.column });
    else openInEditor();
  };
  const openWithTarget = async (targetId: FileOpenTargetId) => {
    const cwd = fileOwner?.executionCwd ?? workingDirectory;
    try {
      await desktop()?.openPreferredPath(titlePath, target.line, {
        targetId,
        workspaceRoot: cwd,
        persistPreferredTargetPath: cwd,
        column: target.column,
      });
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
  };
  const saveFileAs = async () => {
    try {
      const blob = await readChipFileBlob(titlePath, workingDirectory, conversationId, fileOwner);
      await saveBlobFile(blob, fileName || target.path.split(/[\\/]/).pop() || "file");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : t("保存副本失败"), "error");
    }
  };
  const copyFileContents = async () => {
    try {
      const blob = await readChipFileBlob(titlePath, workingDirectory, conversationId, fileOwner);
      await copyText(await blob.text(), t("文件内容"), t("文件内容已复制。"));
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
  };
  const { onContextMenu, menu } = useContextMenu(() => {
    const items: ContextMenuItem[] = [
      {
        label: t(opensInPreview ? "预览文件" : "在编辑器中打开"),
        onClick: openInEditor,
        disabled: workspaceRoot === "",
      },
    ];
    if (isDesktop() && workspaceRoot !== "") {
      if (externalTargets.length > 0) {
        items.push({
          label: t("fileChip.openWith"),
          submenu: externalTargets.map((item) => ({
            label: item.label,
            icon: <FileOpenTargetIcon target={item} />,
            onClick: () => { void openWithTarget(item.id); },
          })),
        });
      }
      items.push(
        { label: t("使用默认应用打开"), onClick: () => { void openPath(titlePath); } },
        { label: t("在资源管理器中显示"), onClick: () => { void revealPath(titlePath); } },
      );
    }
    if (workspaceRoot !== "") {
      items.push(
        { label: t("另存为…"), onClick: () => { void saveFileAs(); } },
        { label: t("fileChip.copyContents"), onClick: () => { void copyFileContents(); } },
      );
    }
    items.push(
      { label: "", separator: true },
      { label: t("复制路径"), onClick: () => { void copyText(titlePath, t("路径")); } },
    );
    return items;
  });

  return (
    <span className="md-file-reference-wrap relative inline" onContextMenu={onContextMenu}>
      {presentation === "link" ? <InlineFileReference filename={target.path} extension={extension} label={label}
        title={tooltipText ?? titlePath} disabled={workspaceRoot === ""} onOpen={openFile}>
        {directory ? <span className="md-file-chip-directory">{directory}</span> : null}
        <span className="md-file-chip-name">{fileName}</span>
        {meta ? <>{separator}<span className="md-file-chip-meta">{meta}</span></> : null}
      </InlineFileReference> : <button
        type="button"
        onClick={openFile}
        onAuxClick={event => { if (event.button === 1) openFile(event); }}
        disabled={workspaceRoot === ""}
        title={tooltipText ?? titlePath}
        aria-label={label}
        className={`${fileChipClassName} md-file-code-reference`}
        data-presentation="code"
        data-ext={extension || "file"}
        data-file-reference=""
        data-markdown-copy-text={label}
      >
        {fileIcon(target.path, { size: 14, className: "md-file-link-icon" })}
        <span className="md-file-chip-label">
          {directory ? <span className="md-file-chip-directory">{directory}</span> : null}
          <span className="md-file-chip-name">{fileName}</span>
          {meta ? <span className="md-file-chip-meta">{meta}</span> : null}
        </span>
      </button>}
      {menu}
    </span>
  );
};

const GenericFileReferenceChip = ({ target, children, workspaceRoot, conversationId, fileOwner, openFileLinksInSidePanel, tooltipText, presentation = "link" }: { target: FileTarget; children: React.ReactNode; tooltipText?: string; presentation?: "link" | "code" } & MessageResourceScope) => {
  const { t } = useI18n();
  const workingDirectory = useAppStore((s) => workspaceRoot ?? s.workingDirectory);
  const label = textFromReactNode(children) || target.path;
  const { directory, name } = displayPathParts(label);
  const titlePath = absoluteReferencePath(target.path, workingDirectory);
  const previewInsideWorkspace = pathWithinWorkspace(titlePath, workingDirectory || "");
  const extension = fileExtensionFromPath(target.path) || fileExtensionFromPath(label);
  const externalTargets = useChipOpenTargets();
  const openInApp = () => {
    if (previewInsideWorkspace) openWorkspaceFilePreview({ ...target, name, ...filePreviewScope(workingDirectory, conversationId, fileOwner) });
    else void openPath(titlePath);
  };
  const openFile = (event: FileReferenceGesture) => {
    const openPreferred = () => { void openPreferredFile(titlePath, fileOwner?.executionCwd ?? workingDirectory, undefined, openInApp); };
    if (openFileLinksInSidePanel && previewInsideWorkspace) openWorkspaceFileLink({ ...target, name,
      ...filePreviewScope(workingDirectory, conversationId, fileOwner) }, event, openInApp);
    else if (isDesktop()) openPreferred();
    else openInApp();
  };
  const openWithTarget = async (targetId: FileOpenTargetId) => {
    const cwd = fileOwner?.executionCwd ?? workingDirectory;
    try {
      await desktop()?.openPreferredPath(titlePath, undefined, {
        targetId,
        workspaceRoot: cwd,
        persistPreferredTargetPath: cwd,
      });
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
  };
  const saveFileAs = async () => {
    try {
      const blob = await readChipFileBlob(titlePath, workingDirectory, conversationId, fileOwner);
      await saveBlobFile(blob, name || target.path.split(/[\\/]/).pop() || "file");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : t("保存副本失败"), "error");
    }
  };
  const { onContextMenu, menu } = useContextMenu(() => {
    const items: ContextMenuItem[] = [
      {
        label: t(previewInsideWorkspace ? "预览文件" : "打开"),
        onClick: openInApp,
        disabled: workspaceRoot === "",
      },
    ];
    if (isDesktop() && workspaceRoot !== "") {
      if (externalTargets.length > 0) {
        items.push({
          label: t("fileChip.openWith"),
          submenu: externalTargets.map((item) => ({
            label: item.label,
            icon: <FileOpenTargetIcon target={item} />,
            onClick: () => { void openWithTarget(item.id); },
          })),
        });
      }
      items.push(
        { label: t("使用默认应用打开"), onClick: () => { void openPath(titlePath); } },
        { label: t("在资源管理器中显示"), onClick: () => { void revealPath(titlePath); } },
      );
    }
    if (workspaceRoot !== "") {
      items.push({ label: t("另存为…"), onClick: () => { void saveFileAs(); } });
    }
    items.push(
      { label: "", separator: true },
      { label: t("复制路径"), onClick: () => { void copyText(titlePath, t("路径")); } },
    );
    return items;
  });

  return (
    <span className="md-file-reference-wrap relative inline" onContextMenu={onContextMenu}>
      {presentation === "link" ? <InlineFileReference filename={target.path} extension={extension} label={label}
        title={tooltipText ?? t("打开 {path}", { path: titlePath })} disabled={workspaceRoot === ""} onOpen={openFile}>
        {directory ? <span className="md-file-chip-directory">{directory}</span> : null}
        <span className="md-file-chip-name">{name}</span>
      </InlineFileReference> : <button
        type="button"
        disabled={workspaceRoot === ""}
        onClick={openFile}
        onAuxClick={event => { if (event.button === 1) openFile(event); }}
        title={tooltipText ?? titlePath}
        aria-label={label}
        className={`${fileChipClassName} md-file-code-reference`}
        data-presentation="code"
        data-ext={extension || "file"}
      >
        {fileIcon(target.path, { size: 14, className: "md-file-link-icon" })}
        <span className="md-file-chip-label">
          {directory ? <span className="md-file-chip-directory">{directory}</span> : null}
          <span className="md-file-chip-name">{name}</span>
        </span>
      </button>}
      {menu}
    </span>
  );
};

const FolderReferenceChip = ({ target, children, workspaceRoot, tooltipText }: { target: FolderTarget; children: React.ReactNode; tooltipText?: string } & MessageResourceScope) => {
  const { t } = useI18n();
  const workingDirectory = useAppStore((s) => workspaceRoot ?? s.workingDirectory);
  const label = textFromReactNode(children) || target.path;
  const { name } = displayPathParts(label.replace(/[\\/]+$/, ""));
  const titlePath = absoluteReferencePath(target.path, workingDirectory);
  const revealInTree = () => useAppStore.getState().requestFileTreeReveal(workspaceRoot === undefined ? target.path : titlePath, "folder");
  const { onContextMenu, menu } = useContextMenu(() => [
    {
      label: t("fileChip.revealInTree"),
      onClick: revealInTree,
      disabled: workspaceRoot === "",
    },
    ...(isDesktop() && workspaceRoot !== "" ? [
      { label: t("在资源管理器中显示"), onClick: () => { void revealPath(titlePath); } },
    ] : []),
    { label: "", separator: true },
    { label: t("复制路径"), onClick: () => { void copyText(titlePath, t("路径")); } },
  ]);

  return (
    <span className="md-file-reference-wrap relative inline" onContextMenu={onContextMenu}>
      <InlineFileReference filename={`${target.path}/`} extension="folder" label={label} folder disabled={workspaceRoot === ""}
        title={tooltipText ?? t("在文件树中显示 {path}", { path: titlePath })}
        onOpen={revealInTree}>
        <span className="md-file-chip-name">{name}</span>
      </InlineFileReference>
      {menu}
    </span>
  );
};

export function renderPromptFileReference(link: { elementKey: string; href: string; label: string }, scope: MessageResourceScope) {
  const target = promptFileReference(link.href, link.label);
  if (target === null) return null;
  const { reference, label, tooltipText } = target;
  if (target.isDirectory) return <FolderReferenceChip key={link.elementKey} target={{ path: reference.path.replace(/[\\/]+$/, "") }}
    tooltipText={tooltipText} {...scope}>{label}</FolderReferenceChip>;
  if (isCodeFilePath(reference.path) || reference.line !== undefined || reference.column !== undefined
    || reference.endLine !== undefined || reference.endColumn !== undefined) {
    return <FileReferenceChip key={link.elementKey} target={reference} tooltipText={tooltipText} {...scope}>{label}</FileReferenceChip>;
  }
  return <GenericFileReferenceChip key={link.elementKey} target={reference} tooltipText={tooltipText} {...scope}>{label}</GenericFileReferenceChip>;
}

const UnverifiedImageIcon = createSourceIconFactory({
  "photo-light-28": {"viewBox":"0 0 28 28","body":"<path fill-rule=\"evenodd\" clip-rule=\"evenodd\" d=\"M17.6475 7.73242C19.5416 7.73242 21.0778 9.26804 21.0781 11.1621C21.0781 13.0564 19.5418 14.5928 17.6475 14.5928C15.7533 14.5926 14.2178 13.0563 14.2178 11.1621C14.2181 9.26817 15.7535 7.73263 17.6475 7.73242ZM17.6475 9.39258C16.6703 9.39279 15.8782 10.185 15.8779 11.1621C15.8779 12.1395 16.6701 12.9324 17.6475 12.9326C18.625 12.9326 19.418 12.1397 19.418 11.1621C19.4177 10.1848 18.6248 9.39258 17.6475 9.39258Z\" fill=\"currentColor\"/> <path fill-rule=\"evenodd\" clip-rule=\"evenodd\" d=\"M21.2002 3.66992C23.481 3.67003 25.33 5.51902 25.3301 7.7998V20.2002C25.33 22.481 23.481 24.33 21.2002 24.3301H6.7998C4.51902 24.33 2.67003 22.481 2.66992 20.2002V7.7998C2.67003 5.51902 4.51902 3.67003 6.7998 3.66992H21.2002ZM4.33008 16.623L5.93848 15.0146C6.68635 14.267 7.66648 13.8931 8.6466 13.8931C9.62666 13.8931 10.6067 14.2669 11.3545 15.0146L19.0088 22.6699H21.2002C22.5642 22.6698 23.6698 21.5642 23.6699 20.2002V7.7998C23.6698 6.43582 22.5642 5.33018 21.2002 5.33008H6.7998C5.43582 5.33018 4.33018 6.43582 4.33008 7.7998V16.623ZM8.6466 15.5531C8.09133 15.5531 7.53604 15.7649 7.1123 16.1885L4.41797 18.8828L4.33008 18.7949V20.2002C4.33018 21.5642 5.43582 22.6698 6.7998 22.6699H16.6621L10.1807 16.1885C9.75702 15.7649 9.20182 15.5531 8.6466 15.5531Z\" fill=\"currentColor\"/>"},
})(["photo-light-28"]);

const MarkdownImageConsent = ({ host, src, onClose, onConfirm, trigger }: {
  host: string; src: string; onClose: () => void; onConfirm: () => void;
  trigger: React.RefObject<HTMLButtonElement>;
}) => {
  const { t } = useI18n();
  const titleId = useId(), descriptionId = useId();
  const dialog = useFocusTrap(true, trigger);
  useWorkbenchFocusGuard(true);
  useEscapeKey(onClose, true, dialog);
  return createPortal(<div className="md-image-consent-backdrop" onPointerDown={event => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId}
      className="md-image-consent-dialog" tabIndex={-1}>
      <button type="button" className="md-image-consent-close" aria-label={t("关闭")} onClick={onClose}>
        <ImageViewCloseIcon size={16} aria-hidden="true" />
      </button>
      <form className="md-image-consent-form" onSubmit={event => { event.preventDefault(); onConfirm(); }}>
        <header className="md-image-consent-heading">
          <h2 id={titleId}>{t("从 {host} 加载图片？", { host })}</h2>
          <p id={descriptionId}>{t("加载图片会联系此网站。它可能会收到你的 IP 地址和图片 URL 中包含的信息。")}</p>
        </header>
        <div className="md-image-consent-url">{src}</div>
        <footer className="md-image-consent-actions">
          <button type="button" data-variant="secondary" onClick={onClose} autoFocus>{t("取消")}</button>
          <button type="submit" data-variant="primary">{t("加载图片")}</button>
        </footer>
      </form>
    </div>
  </div>, document.body);
};

const MarkdownLinkContext = createContext(false);

interface MarkdownGalleryImageEntry {
  src: string;
  alt: string;
  downloadFileName: string;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  parentTrapRef?: React.RefObject<HTMLElement | null> | null;
  onImageError: () => void;
}

interface MarkdownImageGalleryController {
  register: (element: HTMLImageElement, entry: MarkdownGalleryImageEntry) => () => void;
  open: (selectedElement: HTMLImageElement | null, fallback: MarkdownGalleryImageEntry) => void;
}

interface GallerySnapshotEntry {
  element: HTMLImageElement;
  entrySrc: string;
  resolvedSrc: string;
}

const resolvedGalleryImageSrc = (element: HTMLImageElement, entrySrc: string): string =>
  element.currentSrc || element.src || entrySrc;

const sortConnectedGalleryImages = (
  entries: Iterable<[HTMLImageElement, MarkdownGalleryImageEntry]>,
): Array<{ element: HTMLImageElement; entry: MarkdownGalleryImageEntry; resolvedSrc: string }> => Array.from(entries)
  .filter(([element]) => element.isConnected)
  .sort(([left], [right]) => {
    if (left === right) return 0;
    return (left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 ? -1 : 1;
  })
  .map(([element, entry]) => ({
    element,
    entry,
    resolvedSrc: resolvedGalleryImageSrc(element, entry.src),
  }));

const MarkdownImageGalleryContext = createContext<MarkdownImageGalleryController | null>(null);

const downloadFileNameFromImageSrc = (src: string, alt: string): string => {
  try {
    const pathname = new URL(src, "http://localhost").pathname;
    const segment = pathname.split("/").filter(Boolean).pop();
    if (segment) return decodeURIComponent(segment);
  } catch {
    // Fall back to alt text for non-URL or malformed image references.
  }
  return alt.trim() || "image";
};

const MarkdownImageGalleryProvider = ({ children, ownerKey = "" }: { children: React.ReactNode; ownerKey?: string }) => {
  const imagesRef = useRef(new Map<HTMLImageElement, MarkdownGalleryImageEntry>());
  const ambientParentTrapRef = useContext(FocusTrapParentContext);
  const storeConversationId = useAppStore((s) => s.conversationId);
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;
  const mountedRef = useRef(true);
  const syncScheduledRef = useRef(false);
  const [activeGallery, setActiveGallery] = useState<{
    items: Array<MarkdownGalleryImageEntry & { key: string }>;
    snapshot: GallerySnapshotEntry[] | null;
    index: number;
    openingTriggerRef: React.RefObject<HTMLButtonElement | null>;
    openingParentTrapRef: React.RefObject<HTMLElement | null> | null;
    openingOwnerKey: string;
    openingStoreConversationId: string | null;
  } | null>(null);
  const activeGalleryRef = useRef(activeGallery);
  activeGalleryRef.current = activeGallery;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncOpenGallery = useCallback(() => {
    const ordered = sortConnectedGalleryImages(imagesRef.current.entries());
    setActiveGallery((current) => {
      if (!current) return current;
      if (current.openingOwnerKey !== ownerKeyRef.current
        || current.openingStoreConversationId !== useAppStore.getState().conversationId) {
        return null;
      }
      if (!current.snapshot) return current;
      if (ordered.length !== current.snapshot.length) return null;
      for (let i = 0; i < ordered.length; i += 1) {
        const next = ordered[i];
        const prev = current.snapshot[i];
        if (next.element !== prev.element
          || next.entry.src !== prev.entrySrc
          || next.resolvedSrc !== prev.resolvedSrc) {
          return null;
        }
      }
      let metadataChanged = false;
      const nextItems = current.items.map((item, position) => {
        const latest = ordered[position].entry;
        if (item.alt === latest.alt
          && item.downloadFileName === latest.downloadFileName
          && item.triggerRef === latest.triggerRef
          && item.onImageError === latest.onImageError) {
          return item;
        }
        metadataChanged = true;
        return { ...latest, key: item.key };
      });
      return metadataChanged ? { ...current, items: nextItems } : current;
    });
  }, []);

  const scheduleGallerySync = useCallback(() => {
    if (syncScheduledRef.current) return;
    syncScheduledRef.current = true;
    queueMicrotask(() => {
      syncScheduledRef.current = false;
      if (mountedRef.current && activeGalleryRef.current) {
        syncOpenGallery();
      }
    });
  }, [syncOpenGallery]);

  useEffect(() => {
    const current = activeGalleryRef.current;
    if (!current) return;
    if (current.openingOwnerKey !== ownerKey || current.openingStoreConversationId !== storeConversationId) {
      setActiveGallery(null);
      return;
    }
    syncOpenGallery();
  });

  const controller = useMemo<MarkdownImageGalleryController>(() => ({
    register: (element, entry) => {
      imagesRef.current.set(element, entry);
      if (activeGalleryRef.current) scheduleGallerySync();
      return () => {
        if (imagesRef.current.get(element) === entry) {
          imagesRef.current.delete(element);
          if (activeGalleryRef.current) scheduleGallerySync();
        }
      };
    },
    open: (selectedElement, fallback) => {
      const ordered = sortConnectedGalleryImages(imagesRef.current.entries());
      const selectedIndex = selectedElement ? ordered.findIndex(({ element }) => element === selectedElement) : -1;
      const items = selectedIndex >= 0 ? ordered.map(({ entry }) => entry) : [fallback];
      const snapshot = selectedIndex >= 0
        ? ordered.map(({ element, entry, resolvedSrc }) => ({ element, entrySrc: entry.src, resolvedSrc }))
        : null;
      const index = selectedIndex >= 0 ? selectedIndex : 0;
      const openingTriggerRef = items[index]?.triggerRef ?? fallback.triggerRef;
      const openingParentTrapRef = fallback.parentTrapRef ?? null;
      setActiveGallery({
        items: items.map((item, position) => ({ ...item, key: `${position}:${item.src}` })),
        snapshot,
        index,
        openingTriggerRef,
        openingParentTrapRef,
        openingOwnerKey: ownerKeyRef.current,
        openingStoreConversationId: useAppStore.getState().conversationId,
      });
    },
  }), [scheduleGallerySync]);

  const sameOwner = Boolean(
    activeGallery
    && activeGallery.openingOwnerKey === ownerKey
    && activeGallery.openingStoreConversationId === storeConversationId,
  );
  const activeItem = sameOwner && activeGallery ? activeGallery.items[activeGallery.index] ?? null : null;

  const closePreview = useCallback(() => {
    const current = activeGalleryRef.current;
    const target = current?.openingTriggerRef.current ?? null;
    const isSameOwner = Boolean(current)
      && current!.openingOwnerKey === ownerKeyRef.current
      && current!.openingStoreConversationId === useAppStore.getState().conversationId;
    setActiveGallery(null);
    if (isSameOwner && target?.isConnected) {
      queueMicrotask(() => {
        if (
          target.isConnected
          && current!.openingOwnerKey === ownerKeyRef.current
          && current!.openingStoreConversationId === useAppStore.getState().conversationId
          && (!document.activeElement || document.activeElement === document.body || document.activeElement === document.documentElement)
        ) {
          target.focus({ preventScroll: true });
        }
      });
    }
  }, []);

  const handleActiveImageError = useCallback(() => {
    const current = activeGalleryRef.current;
    const item = current?.items[current.index];
    setActiveGallery(null);
    if (item) queueMicrotask(() => item.onImageError());
  }, []);

  return (
    <MarkdownImageGalleryContext.Provider value={controller}>
      {children}
      {sameOwner && activeGallery && activeItem && (
        <FocusTrapParentContext.Provider value={activeGallery.openingParentTrapRef ?? ambientParentTrapRef}>
          <ImageViewDialog
            occurrenceKey={activeItem.key}
            src={activeItem.src}
            alt={activeItem.alt}
            downloadFileName={activeItem.downloadFileName}
            returnFocusRef={activeGallery.openingTriggerRef}
            onClose={closePreview}
            onImageError={handleActiveImageError}
            onPreviousImage={activeGallery.index > 0
              ? () => setActiveGallery(current => current ? { ...current, index: Math.max(0, current.index - 1) } : null)
              : undefined}
            onNextImage={activeGallery.index < activeGallery.items.length - 1
              ? () => setActiveGallery(current => current ? { ...current, index: Math.min(activeGallery.items.length - 1, current.index + 1) } : null)
              : undefined}
          />
        </FocusTrapParentContext.Provider>
      )}
    </MarkdownImageGalleryContext.Provider>
  );
};

const MarkdownImage = ({ workspaceRoot, documentDirectory, conversationId, turnId, sourceThreadId, fileOwner, knownFilePaths: _knownFilePaths, openFileLinksInSidePanel: _openFileLinksInSidePanel, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & MessageResourceScope) => {
  const { t } = useI18n();
  const [remoteApproval, setRemoteApproval] = useState<{ key: string; approved: boolean } | null>(null);
  const [failedRemoteSrc, setFailedRemoteSrc] = useState<string | null>(null);
  const loadTrigger = useRef<HTMLButtonElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const previewTriggerRef = useRef<HTMLButtonElement>(null);
  const isInsideLink = useContext(MarkdownLinkContext);
  const imageGallery = useContext(MarkdownImageGalleryContext);
  const focusTrapParentRef = useContext(FocusTrapParentContext);
  const fallbackOwner = useAppStore(s => s.conversationId || s.activeConversationDraftId || "");
  const rawSrc = typeof props.src === "string" ? props.src : "";
  const alt = typeof props.alt === "string" ? props.alt : "image";
  const artifactId = artifactIdFromReference(rawSrc);
  const isConnected = useAppStore((s) => s.isConnected);
  const sessionId = getWebSocket()?.sessionId;
  const workspaceLocalImage = artifactId ? null : localImageWithinWorkspace(rawSrc, workspaceRoot, conversationId, fileOwner, documentDirectory);
  const blockedLocalImage = !artifactId && Boolean(rawSrc) && isLocalImageUrl(rawSrc) && !workspaceLocalImage;
  const src = artifactId ? artifactResourceUrl({ artifactId, conversationId, sessionId, source: "artifact", isConnected })
    : workspaceLocalImage?.src ?? rawSrc;
  const remoteSrc = !artifactId && !workspaceLocalImage && isPreviewableHttpUrl(src) ? src : "";
  const remoteImagePolicy = useAppStore((s) => s.remoteImagePolicy);
  const allowedRemoteImageDomains = useAppStore((s) => s.allowedRemoteImageDomains);
  const resourceKey = JSON.stringify([conversationId ?? fallbackOwner, sourceThreadId ?? "", turnId ?? "", sessionId ?? "", remoteSrc]);
  const currentResourceKey = useRef(resourceKey);
  currentResourceKey.current = resourceKey;
  useEffect(() => {
    setRemoteApproval(current => current?.key === resourceKey ? current : null);
  }, [resourceKey]);
  let remoteHostname = "";
  if (remoteSrc) {
    try {
      remoteHostname = new URL(remoteSrc).hostname.toLowerCase();
    } catch {
      remoteHostname = "";
    }
  }
  const remoteDomainAllowed = Boolean(remoteHostname) && allowedRemoteImageDomains.includes(remoteHostname);
  const remoteImageAllowed = remoteImagePolicy === "allow" || remoteDomainAllowed
    || (remoteApproval?.key === resourceKey && remoteApproval.approved);
  const remoteImageFailed = Boolean(remoteSrc) && failedRemoteSrc === remoteSrc;
  const remotePreviewable = Boolean(remoteSrc && remoteImageAllowed && !remoteImageFailed);
  const downloadFileName = useMemo(() => downloadFileNameFromImageSrc(src, alt), [alt, src]);
  const markRemoteFailed = useCallback(() => {
    if (remoteSrc) setFailedRemoteSrc(remoteSrc);
  }, [remoteSrc]);

  useEffect(() => {
    if (!remotePreviewable || isInsideLink || !imageGallery || !imageRef.current) return;
    return imageGallery.register(imageRef.current, {
      src,
      alt,
      downloadFileName,
      triggerRef: previewTriggerRef,
      onImageError: markRemoteFailed,
    });
  }, [alt, downloadFileName, imageGallery, isInsideLink, markRemoteFailed, remotePreviewable, src]);

  const previewable = Boolean(src) && !isInsideLink && !remoteImageFailed
    && (Boolean(artifactId) || isPreviewableHttpUrl(src) || isInlineImageDataUrl(src) || Boolean(workspaceLocalImage));

  if (blockedLocalImage || !src) {
    return (
      <span
        role="img"
        aria-label={alt}
        className="my-2 inline-flex max-w-full items-center rounded-[var(--radius-sm,6px)] border border-[var(--border-subtle)] bg-[var(--surface-soft)] px-3 py-2 text-[var(--text-sm)] text-[var(--text-muted)]"
        title={artifactId ? undefined : t("本地图片位于当前工作区之外")}
      >
        {t(artifactId ? (conversationId ? "连接恢复后可预览图片。" : "图片未关联到会话，暂时无法预览。") : "本地图片不可用")}
      </span>
    );
  }

  if (remoteSrc && (remoteImagePolicy === "block" || !remoteImageAllowed)) {
    const hostname = remoteHostname || t("远程主机");
    const consentOpen = remoteImagePolicy !== "block" && remoteApproval?.key === resourceKey && !remoteApproval.approved;
    return <>
      <span
        className="md-remote-image-placeholder"
        data-remote-image-placeholder={remoteSrc}
        data-markdown-copy="exclude"
      >
        <span className="md-image-consent-prompt">
          <span className="sr-only">{alt}</span>
          <UnverifiedImageIcon size={28} aria-hidden="true" />
          {remoteImagePolicy === "block" ? <span>{t("设置中已禁止加载远程图片。")}</span> : <>
            <span>{t("未验证的图片")}</span>
            <button ref={loadTrigger} type="button" className="md-image-load-button" aria-haspopup="dialog"
              onClick={() => setRemoteApproval({ key: resourceKey, approved: false })}>
              {t("加载图片")}
            </button>
          </>}
        </span>
      </span>
      {consentOpen && <MarkdownImageConsent host={hostname} src={remoteSrc} trigger={loadTrigger}
        onClose={() => setRemoteApproval(null)} onConfirm={() => {
          if (currentResourceKey.current === resourceKey && useAppStore.getState().remoteImagePolicy !== "block") {
            setRemoteApproval({ key: resourceKey, approved: true });
          }
        }} />}
    </>;
  }

  if (remoteImageFailed) {
    const activate = (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (isDesktop()) {
        event.preventDefault();
        const modifiers = { ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey };
        const disposition = resolveWebLinkClickDisposition(event);
        if (disposition) void openPreferredWebLink(remoteSrc, conversationId, modifiers, { disposition });
        else void openPreferredWebLink(remoteSrc, conversationId, modifiers);
      } else if (openWebTarget(remoteSrc)) event.preventDefault();
    };
    return (
      <a
        href={remoteSrc}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={alt || t("图片加载失败")}
        className="md-failed-image-placeholder"
        data-remote-image-failed={remoteSrc}
        title={props.title || t("图片加载失败")}
        onClick={activate}
        onAuxClick={event => { if (event.button === 1) activate(event); }}
      >
        <UnverifiedImageIcon size={28} aria-hidden="false" />
      </a>
    );
  }

  const openPreview = () => {
    if (artifactId) {
      openArtifactPreview({ artifactId, conversationId, name: alt, kind: "image" });
      return;
    }
    if (workspaceLocalImage) {
      openWorkspaceFilePreview({
        path: workspaceLocalImage.path,
        name: alt,
        ...filePreviewScope(workspaceRoot ?? useAppStore.getState().workingDirectory, conversationId, fileOwner),
      });
      return;
    }
    if (isPreviewableHttpUrl(src)) {
      imageGallery?.open(imageRef.current, {
        src,
        alt,
        downloadFileName,
        triggerRef: previewTriggerRef,
        parentTrapRef: focusTrapParentRef,
        onImageError: markRemoteFailed,
      });
      return;
    }
    const mediaType = /^data:([^;,]+)/i.exec(src)?.[1] || "image/png";
    let hash = 0;
    for (let index = 0; index < src.length; index += 1) {
      hash = ((hash << 5) - hash + src.charCodeAt(index)) | 0;
    }
    openLocalFilePreview({
      id: `markdown-image-${Math.abs(hash)}`,
      name: alt,
      mediaType,
      url: src,
      conversationId,
    });
  };

  const previewTitle = remoteSrc ? t("图片预览") : t("在预览面板中打开");

  const image = (
    <img
      {...props}
      ref={imageRef}
      src={src}
      referrerPolicy={props.referrerPolicy ?? (remoteSrc ? "no-referrer" : undefined)}
      className={`md-content-image max-w-full max-h-[480px] rounded-[var(--radius-sm,6px)] border border-[var(--border-subtle)] my-2 block object-contain bg-[var(--surface-soft)]${previewable ? " cursor-zoom-in" : ""}`}
      loading="lazy"
      title={previewable ? previewTitle : props.title}
      onClick={props.onClick}
      onError={(event) => {
        props.onError?.(event);
        if (remoteSrc) markRemoteFailed();
      }}
    />
  );

  return previewable ? (
    <button
      ref={previewTriggerRef}
      type="button"
      aria-label={t("在预览中打开 {name}", { name: alt })}
      aria-haspopup={remoteSrc ? "dialog" : undefined}
      data-message-image={remoteSrc ? "original" : undefined}
      className="block max-w-full border-0 bg-transparent p-0 text-left"
      onClick={(event) => {
        if (event.defaultPrevented) return;
        event.currentTarget.focus({ preventScroll: true });
        openPreview();
      }}
    >
      {image}
    </button>
  ) : image;
};

/** Download with the original owner at click time, keeping the playback URL stable. */
const loadLocalAudioOriginal = async (src: string): Promise<Blob> => {
  const resource = new URL(src);
  if (resource.pathname.endsWith("/workspace/browser-raw")) {
    return fetchConversationBrowserOriginal({ conversationId: resource.searchParams.get("conversation_id")!,
      executionCwd: resource.searchParams.get("execution_cwd")!, environmentId: resource.searchParams.get("environment_id") || undefined },
    resource.searchParams.get("path")!);
  }
  const freshSrc = artifactResourceUrl({ source: "workspace", originalUrl: src,
    sessionId: getWebSocket()?.sessionId ?? workspaceRequestOwner()?.session_id, isConnected: useAppStore.getState().isConnected });
  const response = await fetchWithTimeout(freshSrc, { headers: authHeaders() });
  if (!response.ok) throw new Error("Audio resource unavailable");
  return response.blob();
};

const MarkdownMedia = ({ allowPlayableMedia = true, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & MessageResourceScope) => {
  const { t } = useI18n();
  const fallbackOwner = useAppStore(s => s.conversationId || s.activeConversationDraftId || "");
  const workingDirectory = useAppStore(s => props.workspaceRoot ?? s.workingDirectory);
  const isConnected = useAppStore(s => s.isConnected);
  const sessionId = useAppStore(() => getWebSocket()?.sessionId ?? workspaceRequestOwner()?.session_id ?? "");
  const { scopeId, conversationId: fileConversationId, executionCwd, browserRoot, environmentId } = props.fileOwner ?? {};
  const fileOwner = useMemo<WorkspaceFileOwner | undefined>(() => {
    if (scopeId === undefined || executionCwd === undefined || browserRoot === undefined) return undefined;
    return { scopeId, conversationId: fileConversationId ?? null, executionCwd, browserRoot, environmentId };
  }, [scopeId, fileConversationId, executionCwd, browserRoot, environmentId]);
  const rawSrc = typeof props.src === "string" ? props.src : "";
  // SqqO.sJ classifies playable audio MIME only for data media or absolute paths.
  // In particular, an ordinary HTTPS .mp3 remains in the image/consent path.
  const dataAudio = isInlineAudioDataUrl(rawSrc);
  const dataVideo = isInlineVideoDataUrl(rawSrc);
  const absolutePath = windowsAbsolutePathPattern.test(rawSrc) || (rawSrc.startsWith("/") && !rawSrc.startsWith("//"));
  const mediaMime = mediaTypeForPath(rawSrc);
  const audioMedia = dataAudio || (absolutePath && mediaMime.startsWith("audio/"));
  const remoteVideo = !dataVideo && isPreviewableHttpUrl(rawSrc) && mediaMime.startsWith("video/");
  const localVideo = !dataVideo && !remoteVideo && (isExplicitLocalImageUrl(rawSrc) || isWorkspaceRelativeEditorPath(rawSrc)) && mediaMime.startsWith("video/");
  const videoMedia = dataVideo || localVideo || remoteVideo;
  const owner = props.conversationId ?? props.fileOwner?.conversationId ?? fallbackOwner;
  // Signed URLs include an expiry second. Preserve the resource through locale
  // and theme renders, while renewing authorization when its scope changes.
  const needsLocalMedia = (audioMedia && !dataAudio) || localVideo;
  const local = useMemo(() => !needsLocalMedia || !allowPlayableMedia ? null
    : localImageWithinWorkspace(rawSrc, workingDirectory, props.conversationId, fileOwner, props.documentDirectory),
  [needsLocalMedia, allowPlayableMedia, rawSrc, workingDirectory, props.conversationId, fileOwner,
    props.documentDirectory, owner, sessionId, isConnected]);
  if (!audioMedia && !videoMedia) return <MarkdownImage {...props} />;
  const src = allowPlayableMedia
    ? (dataAudio || dataVideo || remoteVideo ? rawSrc : local?.src)
    : undefined;
  const key = JSON.stringify([owner, workingDirectory, props.turnId, props.sourceThreadId, fileOwner,
    props.documentDirectory, sessionId, isConnected, allowPlayableMedia, src || rawSrc]);
  if (videoMedia) {
    return <MarkdownVideo key={key} sourcePath={rawSrc} src={src || undefined}
      loadOriginal={local?.src ? () => loadLocalAudioOriginal(local.src) : undefined}
      label={props.alt || t("markdownVideo.defaultLabel")} title={props.title} />;
  }
  return <MarkdownAudio key={key} sourcePath={rawSrc} src={src || undefined}
    loadOriginal={local?.src ? () => loadLocalAudioOriginal(local.src) : undefined}
    label={props.alt || t("音频")} title={props.title} />;
};

const MarkdownResourceContext = createContext<MessageResourceScope>({});

const MarkdownRenderContext = createContext<{
  resolvedTheme: ResolvedTheme;
  scopeId: string;
  headingId: ReturnType<typeof createMarkdownHeadingIdAssigner>;
  streamingTail: boolean;
  source: string;
  allowWideBlocks: boolean;
  direction: "auto" | "ltr" | "rtl";
} | null>(null);

const MarkdownTablePreviewContext = createContext<{
  idPrefix: string;
  beforeNavigate: () => void;
} | null>(null);

type MarkdownContainerPrefix = { quote: true } | { indentation: number };
const markdownContainerSource = (source: string, node?: MarkdownHtmlNode, prefixes: MarkdownContainerPrefix[] = [], trim = true): string => {
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  if (start === undefined || end === undefined) return "";
  const normalized = source.slice(start, end).split("\n").map((raw, index) => {
    if (index === 0) return raw;
    let line = raw;
    for (const prefix of prefixes) line = "quote" in prefix ? line.replace(/^[\t ]*>[\t ]?/, "")
      : line.replace(new RegExp(`^[\\t ]{0,${prefix.indentation}}`), "");
    return line;
  }).join("\n");
  return trim ? normalized.trim() : normalized;
};

const normalizeMarkdownCodeFences = () => (tree: MarkdownHtmlNode, file: { toString(): string }) => {
  const source = file.toString();
  const lastBlock = (node: MarkdownHtmlNode): MarkdownHtmlNode | undefined => {
    for (let index = (node.children?.length ?? 0) - 1; index >= 0; index--) {
      const child = node.children![index];
      if (child.type !== "text" || child.value?.trim()) return child;
    }
    return undefined;
  };
  let tail = lastBlock(tree);
  while (tail && ["blockquote", "ul", "ol", "li"].includes(tail.tagName ?? "")) tail = lastBlock(tail);
  const visit = (node: MarkdownHtmlNode, prefixes: MarkdownContainerPrefix[]): void => {
    if (node.tagName === "blockquote") prefixes = [...prefixes, { quote: true }];
    if (node.tagName === "li" && node.position?.start.offset !== undefined) {
      const marker = /^(?:[-+*]|\d+[.)])[\t ]+/.exec(source.slice(node.position.start.offset));
      if (marker) prefixes = [...prefixes, { indentation: marker[0].length }];
    }
    if (node.tagName === "pre") {
      const code = node.children?.find(child => child.tagName === "code");
      if (code) {
        const lines = markdownContainerSource(source, node, prefixes, false).split(/\r\n|\n|\r/);
        const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[0] ?? "");
        const closing = opening && lines.length > 1 && new RegExp(`^ {0,3}${opening[1][0]}{${opening[1].length},}[\\t ]*$`).test(lines.at(-1) ?? "");
        code.properties = { ...code.properties, dataCodeBlock: true, dataCodeFenceOpen: Boolean(node === tail && opening && !closing) };
      }
    }
    node.children?.forEach(child => visit(child, prefixes));
  };
  visit(tree, []);
};

const normalizeMarkdownTables = () => (tree: MarkdownHtmlNode, file: { toString(): string }) => {
  const source = file.toString();
  const text = (node: MarkdownHtmlNode): string => node.type === "text" ? node.value ?? "" : node.children?.map(text).join("") ?? "";
  const visit = (node: MarkdownHtmlNode, prefixes: MarkdownContainerPrefix[]): void => {
    if (node.tagName === "blockquote") prefixes = [...prefixes, { quote: true }];
    if (node.tagName === "li" && node.position?.start.offset !== undefined) {
      const marker = /^(?:[-+*]|\d+[.)])[\t ]+/.exec(source.slice(node.position.start.offset));
      if (marker) prefixes = [...prefixes, { indentation: marker[0].length }];
    }
    if (node.tagName === "table") {
      node.data = { ...node.data, markdownTableSource: markdownContainerSource(source, node, prefixes) };
      const rows = node.children?.flatMap(group => group.children?.filter(row => row.tagName === "tr") ?? []) ?? [];
      const lengths: number[] = [];
      for (const row of rows) row.children?.filter(cell => cell.tagName === "th" || cell.tagName === "td").forEach((cell, column) => {
        lengths[column] = Math.max(lengths[column] ?? 0, text(cell).length);
      });
      for (const row of rows) row.children?.filter(cell => cell.tagName === "th" || cell.tagName === "td").forEach((cell, column) => {
        const length = lengths[column];
        cell.properties = { ...cell.properties, dataColSize: length <= 40 ? "sm" : length <= 100 ? "md" : length <= 160 ? "lg" : "xl" };
      });
    }
    node.children?.forEach(child => visit(child, prefixes));
  };
  visit(tree, []);
};

const scopeMarkdownFootnotes = ({ scopeId }: { scopeId: string }) => (tree: MarkdownHtmlNode) => {
  const scoped = (value: string): string => /^(?:user-content-fn(?:ref)?-|footnote-label$)/.test(value) ? `${scopeId}-${value}` : value;
  const visit = (node: MarkdownHtmlNode): void => {
    const props = node.properties;
    if (props) {
      if (typeof props.id === "string") {
        const id = props.id;
        props.id = scoped(id);
        if (node.tagName === "li" && id.startsWith("user-content-fn-")) props.tabIndex = -1;
      }
      if (typeof props.href === "string" && props.href.startsWith("#")) props.href = `#${scoped(props.href.slice(1))}`;
      for (const key of ["ariaDescribedBy", "ariaLabelledBy"]) {
        const value = props[key];
        if (Array.isArray(value)) props[key] = value.map(id => typeof id === "string" ? scoped(id) : id);
        else if (typeof value === "string") props[key] = value.split(/\s+/).map(scoped).join(" ");
      }
    }
    node.children?.forEach(visit);
  };
  visit(tree);
};

const useMarkdownTableLabels = () => {
  const { locale } = useI18n();
  return locale === "zh-CN"
    ? { preview: "表格预览", close: "关闭表格预览", scroll: "可横向滚动的表格", copy: "复制表格", expand: "展开表格", subject: "表格" }
    : { preview: "Table preview", close: "Close table preview", scroll: "Scrollable table", copy: "Copy table", expand: "Expand table", subject: "table" };
};

function MarkdownTablePreview({ children, triggerRef, onClose }: {
  children: React.ReactNode; triggerRef: React.RefObject<HTMLButtonElement>; onClose: () => void;
}) {
  const labels = useMarkdownTableLabels();
  const layout = useImageViewWindowLayout();
  const dialogRef = useFocusTrap(true, triggerRef);
  useWorkbenchFocusGuard(true);
  const rawId = useId();
  const previewContext = useMemo(() => ({
    idPrefix: `md-table-preview-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`,
    // Remove the modal and complete its focus restoration before the existing
    // document anchor consumer focuses a destination in the original reply.
    beforeNavigate: () => flushSync(onClose),
  }), [rawId, onClose]);
  useEscapeKey(onClose, true, dialogRef);
  return createPortal(<div ref={dialogRef} role="dialog" aria-modal="true" aria-label={labels.preview}
    className="mc-image-view-dialog" tabIndex={-1} data-presentation="classic" data-markdown-copy="exclude"
    data-windows-electron={layout.windowsElectron || undefined} style={{ "--codex-window-zoom": layout.windowZoom } as React.CSSProperties}
    onClick={event => event.stopPropagation()} onAuxClick={event => event.stopPropagation()}
    onPointerDown={event => { if (event.target === event.currentTarget) { event.preventDefault(); onClose(); } }}>
    <div className="mc-image-view-dialog-frame" data-right-window-controls={layout.rightWindowControls || undefined}
      onPointerDown={event => { if (event.target === event.currentTarget) { event.preventDefault(); onClose(); } }}>
      <div className="mc-image-view-dialog-actions">
        <button type="button" className="mc-image-view-dialog-control" aria-label={labels.close}
          onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
          onClick={event => { event.stopPropagation(); onClose(); }}><ImageViewCloseIcon size={18} aria-hidden="true" /></button>
      </div>
      <div className="md-prose md-table-preview">
        <div className="md-table-scroller md-table-preview-scroller" role="region" aria-label={labels.scroll} tabIndex={0}>
          <div className="md-table-preview-content">
            <FocusTrapParentContext.Provider value={dialogRef}>
              <MarkdownTablePreviewContext.Provider value={previewContext}>{children}</MarkdownTablePreviewContext.Provider>
            </FocusTrapParentContext.Provider>
            <div aria-hidden="true" className="md-table-preview-bottom" />
          </div>
          <div aria-hidden="true" className="md-table-preview-end" />
        </div>
      </div>
    </div>
  </div>, document.body);
}

function MarkdownTable({ node, ...props }: MarkdownElementProps<React.HTMLAttributes<HTMLTableElement>>) {
  const labels = useMarkdownTableLabels();
  const { source, allowWideBlocks } = useContext(MarkdownRenderContext)!;
  const raw = (node as MarkdownHtmlNode)?.data?.markdownTableSource ?? markdownContainerSource(source, node as MarkdownHtmlNode);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const expandRef = useRef<HTMLButtonElement>(null);
  const measuredRef = useMeasuredMarkdownBlock<HTMLDivElement>();
  const [overflow, setOverflow] = useState(false);
  const [preview, setPreview] = useState(false);
  useEffect(() => {
    const scroller = scrollerRef.current!;
    const table = tableRef.current!;
    const measure = () => setOverflow(scroller.scrollWidth > scroller.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    observer.observe(table);
    measure();
    return () => observer.disconnect();
  }, []);
  const copy = useCallback(async () => {
    const wrapper = tableRef.current?.parentElement;
    const content = wrapper && readMarkdownClipboard(wrapper);
    return Boolean(content && await copyContent({ ...content, "text/plain": raw }, labels.subject));
  }, [raw, labels.subject]);
  const scrollFromControl = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const scroller = scrollerRef.current;
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || (event.altKey && !mac)
      || !scroller || scroller.scrollWidth <= scroller.clientWidth || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    scroller.scrollBy({ left: (event.key === "ArrowLeft" ? -1 : 1) * (event.altKey ? scroller.clientWidth : 40) });
  };
  const table = <table {...props} dir="auto" className="md-table" />;
  return <div ref={measuredRef} className="md-table-wrap md-measured-block" data-markdown-table
    data-wide-block={allowWideBlocks ? "" : undefined} tabIndex={-1}>
    <div ref={scrollerRef} className={`md-table-scroller${overflow ? " md-horizontal-scroll-fade" : ""}`}
      data-horizontal-scroll aria-label={overflow ? labels.scroll : undefined} role={overflow ? "region" : undefined}
      tabIndex={overflow ? 0 : undefined}>
      <div className="md-table-content"><table {...props} ref={tableRef} dir="auto" className="md-table" /></div>
    </div>
    <div className="md-table-controls" data-markdown-copy="exclude" data-visible={preview || undefined}>
      <CopyButton text={raw} label={labels.copy} className="md-table-action" onCopy={copy} onKeyDown={scrollFromControl} />
      {(allowWideBlocks || overflow) && <Tip content={labels.expand} delayDuration={250}>
        <button ref={expandRef} type="button" className="md-table-action" aria-label={labels.expand}
          aria-haspopup="dialog" aria-expanded={preview} onClick={() => setPreview(true)}><VisualizationExpandIcon /></button>
      </Tip>}
    </div>
    {preview && <MarkdownTablePreview triggerRef={expandRef} onClose={() => setPreview(false)}>{table}</MarkdownTablePreview>}
  </div>;
}

// Component identities stay fixed while the tail becomes a committed block.
// Render context can change without replacing the reader's DOM or selection.

const heading = (level: 1 | 2 | 3 | 4 | 5 | 6) => ({ node, ...props }: MarkdownPositionedProps<React.HTMLAttributes<HTMLHeadingElement>>) => {
    const { headingId, direction } = useContext(MarkdownRenderContext)!;
    const base = markdownHeadingSlug(textFromReactNode(props.children));
    const id = props.id?.endsWith("-footnote-label") ? props.id : headingId(base, node?.position?.start?.line);
    const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
    const className = `md-heading${props.className ? ` ${props.className}` : ""}`;
    return <Tag {...props} dir={props.dir ?? direction} id={id} data-markdown-heading={base} tabIndex={-1} className={className} style={{ scrollMarginTop: 16, ...props.style }} />;
  };
const MarkdownDetails = ({ node: _node, children, open, "data-md-summary": summary, ...props }:
  MarkdownElementProps<React.DetailsHTMLAttributes<HTMLDetailsElement>> & { "data-md-summary"?: string }) => {
  const resources = useContext(MarkdownResourceContext);
  const owner = JSON.stringify([resources.conversationId, resources.sourceThreadId, resources.turnId]);
  return <details {...props} key={owner} open={open} className="md-details">
    <summary className="md-details-summary">
      <ChevronRightCompact size={14} className="md-details-chevron" aria-hidden="false" />{summary}
    </summary>
    <div className="md-details-content">{children}</div>
  </details>;
};

const markdownComponents: MarkdownComponents = {
  details: MarkdownDetails,
  code({ className, children, node, "data-code-fence-open": fenceOpen, "data-code-block": codeBlock }: MarkdownCodeProps) {
    const { resolvedTheme, streamingTail, allowWideBlocks } = useContext(MarkdownRenderContext)!;
    const resourceScope = useContext(MarkdownResourceContext);
    const text = String(children ?? "").replace(/\n$/, "");
    const match = /language-([^\s]+)/.exec(className ?? "");
    const language = match?.[1]?.toLowerCase() ?? "";
    const nodePos = node?.position;
    const isBlock = nodePos && nodePos.end.line > nodePos.start.line;
    if (match || isBlock || codeBlock) return <MarkdownCodeFence text={text} language={language || undefined}
      resolvedTheme={resolvedTheme} isCodeFenceOpen={Boolean(streamingTail && fenceOpen)} allowWideBlocks={allowWideBlocks} />;
    const inlineEditorTarget = knownFileTarget(workspaceFileTargetFromHref(text, resourceScope.workspaceRoot, resourceScope.documentDirectory), resourceScope, true);
    if (inlineEditorTarget) {
      return <FileReferenceChip target={inlineEditorTarget} presentation="code" {...resourceScope}>{children}</FileReferenceChip>;
    }
    const inlineFileTarget = knownFileTarget(workspaceGenericFileTargetFromHref(text, resourceScope.workspaceRoot, resourceScope.documentDirectory), resourceScope, true);
    if (inlineFileTarget) {
      return <GenericFileReferenceChip target={inlineFileTarget} presentation="code" {...resourceScope}>{children}</GenericFileReferenceChip>;
    }
    return (
      <code className={`md-inline-code${className ? ` ${className}` : ""}`} data-markdown-copy="inline-code" dir="ltr">
        {children}
      </code>
    );
  },
  a: ({ node: _node, ...props }: MarkdownElementProps<React.AnchorHTMLAttributes<HTMLAnchorElement>>) => {
    const { scopeId } = useContext(MarkdownRenderContext)!;
    const tablePreview = useContext(MarkdownTablePreviewContext);
    const resourceScope = useContext(MarkdownResourceContext);
    const href = typeof props.href === "string" ? props.href : "";
    const linkElement = (() => {
      if (href.startsWith("#")) {
        const fragment = decodeMarkdownFragment(href.slice(1));
        const footnote = fragment.startsWith(`${scopeId}-user-content-fn`);
        const targetId = footnote ? fragment : `${scopeId}-${markdownHeadingSlug(fragment)}`;
        return (
          <a
            {...props}
            id={tablePreview && props.id?.startsWith(`${scopeId}-user-content-fnref-`)
              ? `${tablePreview.idPrefix}-${props.id}` : props.id}
            href={`#${targetId}`}
            className="md-text-link"
            onClick={(event) => {
              event.preventDefault();
              const navigate = (element: HTMLElement | null | undefined) => {
                if (!element) return;
                tablePreview?.beforeNavigate();
                if (!element.isConnected) return;
                element.scrollIntoView({ behavior: programmaticScrollBehavior(useAppStore.getState()), block: "start" });
                element.focus({ preventScroll: true });
              };
              if (footnote) {
                const element = document.getElementById(targetId);
                if (element && document.getElementById(scopeId)?.contains(element)) {
                  navigate(element);
                }
                return;
              }
              const slug = markdownHeadingSlug(decodeMarkdownFragment(href.slice(1)));
              const root = document.getElementById(scopeId);
              const headings = [...(root?.querySelectorAll<HTMLElement>("[data-markdown-heading]") ?? [])];
              const assignments = new Map<string, number>();
              const assignedMatch = headings.find(
                (heading) => assignMarkdownHeadingSlug(assignments, heading.dataset.markdownHeading || "") === slug,
              );
              const exact = document.getElementById(targetId);
              const exactInScope = exact && root?.contains(exact) ? exact : undefined;
              const element = assignedMatch
                ?? exactInScope
                ?? headings.find((heading) => heading.dataset.markdownHeading === slug);
              navigate(element);
            }}
          >
            {props.children}
          </a>
        );
      }
      const actionFilePath = actionFilePathFromHref(href, resourceScope.workspaceRoot, resourceScope.documentDirectory);
      const parsedEditorTarget = actionFilePath
        ? workspaceFileTargetFromHref(actionFilePath, resourceScope.workspaceRoot, resourceScope.documentDirectory)
        : editorTargetFromHref(href, resourceScope.workspaceRoot, resourceScope.documentDirectory);
      const editorTarget = href.startsWith("minicode-file-ref:") || actionFilePath
        ? knownFileTarget(parsedEditorTarget, resourceScope)
        : parsedEditorTarget;
      const fileTarget = editorTarget
        ? null
        : actionFilePath
          ? knownFileTarget(workspaceGenericFileTargetFromHref(actionFilePath, resourceScope.workspaceRoot, resourceScope.documentDirectory), resourceScope)
          : workspaceGenericFileTargetFromHref(href, resourceScope.workspaceRoot, resourceScope.documentDirectory);
      const folderTarget = editorTarget || fileTarget
        ? null
        : workspaceFolderTargetFromHref(href, resourceScope.workspaceRoot, resourceScope.documentDirectory);
      const opensInApp = isPreviewableHttpUrl(href);
      if (href.startsWith("minicode-file-ref:") && !editorTarget) {
        return <span className="font-[var(--font-mono)] text-[0.9em]">{props.children}</span>;
      }
      if (editorTarget) {
        return <FileReferenceChip target={editorTarget} {...resourceScope}>{props.children}</FileReferenceChip>;
      }
      if (fileTarget) {
        return <GenericFileReferenceChip target={fileTarget} {...resourceScope}>{props.children}</GenericFileReferenceChip>;
      }
      if (folderTarget) {
        return <FolderReferenceChip target={folderTarget} {...resourceScope}>{props.children}</FolderReferenceChip>;
      }
      if (opensInApp) {
        return <WebsiteLink {...props} href={href} conversationId={resourceScope.conversationId} />;
      }
      return (
        <a
          {...props}
          target="_blank"
          rel="noreferrer"
          className="md-text-link"
          onClick={(event) => {
            props.onClick?.(event);
            if (event.defaultPrevented) return;
            if (openWebTarget(href)) event.preventDefault();
          }}
        >
          {props.children}
        </a>
      );
    })();
    return <MarkdownLinkContext.Provider value={true}>{linkElement}</MarkdownLinkContext.Provider>;
  },

  pre: ({ children }) => <>{children}</>,
  input: ({ node: _node, checked, type, ...props }) => type === "checkbox" ? (
    <div className="md-task-checkbox-wrap" data-markdown-copy="contents">
      <button type="button" className="md-task-checkbox" role="checkbox"
        aria-label={props["aria-label"]} aria-checked={Boolean(checked)}
        data-state={checked ? "checked" : "unchecked"} disabled>
        {checked && <span className="md-task-checkbox-indicator" data-state="checked">
          <MarkdownTaskCheckmark size={12} aria-hidden="true" />
        </span>}
      </button>
    </div>
  ) : <input {...props} type={type} checked={checked} />,
  p: ({ node: _node, ...props }: MarkdownElementProps<React.HTMLAttributes<HTMLParagraphElement>>) => {
    const direction = useContext(MarkdownRenderContext)?.direction ?? "auto";
    return <p {...props} dir={props.dir ?? direction} className="md-paragraph" />;
  },
  ul: ({ className, node: _node, ...props }: MarkdownElementProps<React.HTMLAttributes<HTMLUListElement>>) => {
    const direction = useContext(MarkdownRenderContext)?.direction ?? "auto";
    return <ul {...props} dir={props.dir ?? direction} className={`md-list ${className?.includes("contains-task-list") ? "md-task-list" : "md-unordered-list"}${className ? ` ${className}` : ""}`} />;
  },
  ol: ({ className, node: _node, ...props }: MarkdownElementProps<React.HTMLAttributes<HTMLOListElement>>) => {
    const direction = useContext(MarkdownRenderContext)?.direction ?? "auto";
    const items = Children.toArray(props.children).filter(isValidElement);
    const allTasks = className?.includes("contains-task-list") && items.length > 0
      && items.every((item) => (item.props as { className?: string }).className?.includes("task-list-item"));
    return <ol {...props} dir={props.dir ?? direction} className={`md-list ${allTasks ? "md-task-list" : "md-ordered-list"}${className ? ` ${className}` : ""}`} />;
  },
  li: ({ className, node: _node, ...props }: MarkdownElementProps<React.HTMLAttributes<HTMLLIElement>>) => (
    <li {...props} className={`md-list-item${className ? ` ${className}` : ""}`} />
  ),
  table: MarkdownTable,
  thead: ({ node: _node, ...props }) => <thead {...props} dir="auto" className="md-table-head" />,
  tbody: ({ node: _node, ...props }) => <tbody {...props} dir="auto" className="md-table-body" />,
  tr: ({ node: _node, ...props }) => <tr {...props} dir="auto" className="md-table-row" />,
  th: ({ node: _node, ...props }: MarkdownElementProps<React.ThHTMLAttributes<HTMLTableCellElement>>) => (
    <th {...props} dir="auto" align={props.style?.textAlign as "left" | "center" | "right" | undefined}
      className={`md-table-header-cell${Children.count(props.children) === 1 ? " md-table-single-child" : ""}`} />
  ),
  td: ({ node: _node, ...props }: MarkdownElementProps<React.TdHTMLAttributes<HTMLTableCellElement>>) => (
    <td {...props} dir="auto" align={props.style?.textAlign as "left" | "center" | "right" | undefined}
      className={`md-table-cell${/^\d+$/.test(textFromReactNode(props.children)) ? " md-table-numeric" : ""}${Children.count(props.children) === 1 ? " md-table-single-child" : ""}`} />
  ),
  blockquote: ({ node: _node, ...props }: MarkdownElementProps<React.BlockquoteHTMLAttributes<HTMLQuoteElement>>) => {
    const direction = useContext(MarkdownRenderContext)?.direction ?? "auto";
    return <blockquote {...props} dir={props.dir ?? direction} className="md-blockquote" />;
  },
  hr: () => <hr className="md-horizontal-rule" />,

  h1: heading(1),
  h2: heading(2),
  h3: heading(3),
  h4: heading(4),
  h5: heading(5),
  h6: heading(6),
  img: ({ node: _node, ...props }: MarkdownElementProps<React.ImgHTMLAttributes<HTMLImageElement>>) => {
    const resourceScope = useContext(MarkdownResourceContext);
    return <MarkdownMedia {...props} {...resourceScope} />;
  },
  div: ({
    node: _node,
    "data-minicode-visualization": id,
    "data-created-thread-id": createdThreadId,
    "data-created-thread-client-id": createdThreadClientId,
    "data-created-thread-title": createdThreadTitle,
    "data-created-thread-workspace": createdThreadWorkspace,
    "data-created-thread-host": createdThreadHost,
    ...props
  }: MarkdownElementProps<React.HTMLAttributes<HTMLDivElement>> & {
    "data-minicode-visualization"?: string;
    "data-created-thread-id"?: string;
    "data-created-thread-client-id"?: string;
    "data-created-thread-title"?: string;
    "data-created-thread-workspace"?: string;
    "data-created-thread-host"?: string;
  }) => {
    if (id) return <OrdinaryVisualizationElement id={id} />;
    if (createdThreadId || createdThreadClientId) {
      return (
        <CreatedThreadCard
          threadId={createdThreadId}
          clientThreadId={createdThreadClientId}
          title={createdThreadTitle}
          workspace={createdThreadWorkspace}
          hostId={createdThreadHost}
        />
      );
    }
    return <div {...props} />;
  },
  span: ({
    node: _node,
    "data-minicode-visualization": id,
    "data-codex-annotation-id": annotationId,
    "data-codex-annotation-index": annotationIndex,
    "data-created-thread-id": createdThreadId,
    "data-created-thread-client-id": createdThreadClientId,
    "data-created-thread-title": createdThreadTitle,
    "data-created-thread-workspace": createdThreadWorkspace,
    "data-created-thread-host": createdThreadHost,
    ...props
  }: MarkdownElementProps<React.HTMLAttributes<HTMLSpanElement>> & {
    "data-minicode-visualization"?: string;
    "data-codex-annotation-id"?: string;
    "data-codex-annotation-index"?: string;
    "data-created-thread-id"?: string;
    "data-created-thread-client-id"?: string;
    "data-created-thread-title"?: string;
    "data-created-thread-workspace"?: string;
    "data-created-thread-host"?: string;
  }) => {
    if (id) return <OrdinaryVisualizationElement id={id} />;
    if (createdThreadId || createdThreadClientId) {
      return (
        <CreatedThreadCard
          threadId={createdThreadId}
          clientThreadId={createdThreadClientId}
          title={createdThreadTitle}
          workspace={createdThreadWorkspace}
          hostId={createdThreadHost}
        />
      );
    }
    if (annotationIndex !== undefined) {
      return (
        <button
          type="button"
          className="mc-codex-annotation-badge"
          data-codex-annotation-id={annotationId || undefined}
          data-codex-annotation-index={annotationIndex}
          title={annotationId ? `Jump to annotation ${annotationIndex}` : `Annotation ${annotationIndex}`}
          onClick={(event) => {
            event.stopPropagation();
            focusQuotedSourceAnchor({ id: annotationId || undefined });
          }}
        >
          {annotationIndex}
        </button>
      );
    }
    return <span {...props} />;
  },
};

const remarkSerializedParagraphBlankLines = () => (tree: MarkdownNode, file?: { value?: unknown }) => {
  const children = tree.children;
  if (!children?.length || typeof file?.value !== "string") return;
  const source = file.value;
  const allParagraphs = children.every((child) => child.type === "paragraph");
  const nextChildren: MarkdownNode[] = [];
  for (let i = 0; i < children.length; i += 1) {
    const current = children[i];
    nextChildren.push(current);
    const next = children[i + 1];
    if (!next) continue;
    const currentStart = current.position?.start?.offset;
    const currentEnd = current.position?.end?.offset;
    const nextStart = next.position?.start?.offset;
    if (currentEnd == null || nextStart == null || currentEnd > nextStart) continue;
    const trailing = currentStart != null ? (source.slice(currentStart, currentEnd).match(/\n+$/)?.[0].length ?? 0) : 0;
    const gap = source.slice(currentEnd, nextStart);
    const gapNewlines = (gap.match(/\n/g) ?? []).length;
    const blankLines = allParagraphs
      ? Math.max(0, trailing + gapNewlines - 1)
      : Math.ceil(Math.max(0, trailing + gapNewlines - 2) / 2);
    if (blankLines > 0) {
      nextChildren.push({
        type: "serializedBlankLines",
        data: {
          hName: "span",
          hProperties: {
            className: ["block", "whitespace-pre-wrap", "md-serialized-blank-lines"],
            "data-markdown-copy": "blank-lines",
          },
        },
        children: [{ type: "text", value: "\n".repeat(blankLines) }],
      });
    }
  }
  tree.children = nextChildren;
};

const SMART_PUNCTUATION_SKIP_TYPES = new Set([
  "code",
  "inlineCode",
  "html",
  "math",
  "inlineMath",
  "definition",
  "linkReference",
  "yaml",
  "toml",
]);

const remarkSmartPunctuation = () => (tree: MarkdownNode) => {
  const visit = (node: MarkdownNode): void => {
    if (!node || (node.type && SMART_PUNCTUATION_SKIP_TYPES.has(node.type))) return;
    if (node.type === "text" && typeof node.value === "string") {
      node.value = applySmartPunctuation(node.value);
      return;
    }
    if (!node.children) return;
    for (const child of node.children) {
      visit(child);
    }
  };
  visit(tree);
};

const remarkPlugins: MarkdownRemarkPlugins = [
  [remarkGfm, { singleTilde: false }],
  remarkDirective,
  normalizeMarkdownDetails,
  preserveTaskListLabels,
  remarkCodexMath,
  normalizeFallbackStrongMarkers,
  preserveMarkdownSoftBreaks,
];

const remarkPluginsWithoutBracketMath: MarkdownRemarkPlugins = [
  [remarkGfm, { singleTilde: false }],
  remarkDirective,
  normalizeMarkdownDetails,
  preserveTaskListLabels,
  [remarkCodexMath, { allowBracketMath: false }],
  normalizeFallbackStrongMarkers,
  preserveMarkdownSoftBreaks,
];

const rehypePlugins: MarkdownRehypePlugins = [
  normalizeTaskListStructure,
  normalizeMarkdownCodeFences,
  normalizeMarkdownTables,
  [rehypeKatex, { strict: "ignore", throwOnError: false }],
];

const markdownUrlTransform = (url: string, key: string, scope: MessageResourceScope) => {
  if (key === "src" && (
    artifactIdFromReference(url)
    || isInlineAudioDataUrl(url)
    || isInlineVideoDataUrl(url)
    || isInlineImageDataUrl(url)
    || isExplicitLocalImageUrl(url)
  )) return url;
  if (url.startsWith("minicode-file-ref:") || url.startsWith("minicode-local-file:")) return url;
  const fileTarget = workspaceFileTargetFromHref(url, scope.workspaceRoot, scope.documentDirectory)
    ?? (url.startsWith("file://")
      ? (workspacePathFromHref(url, { workspaceRoot: scope.workspaceRoot, documentDirectory: scope.documentDirectory }) ? { path: url } : null)
      : workspaceGenericFileTargetFromHref(url, scope.workspaceRoot, scope.documentDirectory))
    ?? workspaceFolderTargetFromHref(url, scope.workspaceRoot, scope.documentDirectory);
  // A basename followed by :line is a file location, not a URL protocol.
  return fileTarget ? url : defaultUrlTransform(url);
};

const preserveWindowsMarkdownFileLinks = (content: string, codeRanges: { start: number; end: number }[]): string => content.replace(
  /(?<!!)\[([^\]\n]+)\]\(\s*([A-Za-z]:\\[^)\n]+)\s*\)/g,
  (match, label: string, path: string, offset: number) => {
    const destinationStart = offset + match.lastIndexOf(path);
    if (codeRanges.some((range) => destinationStart >= range.start && destinationStart < range.end)) return match;
    return `[${label}](minicode-local-file:${encodeURIComponent(path.trim())})`;
  },
);

// Use the Markdown parser's source ranges so every code fence/span keeps its
// literal contents, including tildes, nested backticks, and quoted code blocks.
const markdownCodeRanges = (value: string): { start: number; end: number }[] => {
  const tree = fromMarkdown(value);
  const ranges: { start: number; end: number }[] = [];
  const visit = (node: typeof tree | typeof tree.children[number]): void => {
    if (node.type === "code" || node.type === "inlineCode") {
      ranges.push({ start: node.position!.start.offset!, end: node.position!.end.offset! });
    } else if ("children" in node) {
      node.children.forEach(visit);
    }
  };
  visit(tree);
  return ranges;
};

// Code nodes come only from backtick or tilde fences and spans, or from lines
// indented by four spaces or a tab. Text without those markers has no code
// ranges to protect, so the streaming tail can skip the parser pre-pass.
const mayContainMarkdownCode = (value: string): boolean => /[`~]|(?:^|\n)[ \t]*(?: {4}|\t)/.test(value);

const normalizeMarkdownSource = (value: string): string => {
  value = preprocessMarkdownHtmlDetails(value);
  if (!value.includes("\\")) return value;
  const codeRanges = mayContainMarkdownCode(value) ? markdownCodeRanges(value) : [];
  // Rewrite the destination as a whole so code-formatted link labels remain
  // valid, while Windows links shown inside literal code stay untouched.
  return preserveWindowsMarkdownFileLinks(value, codeRanges);
};

/**
 * Find the split point for incremental rendering during streaming.
 * Returns the index after the last complete block boundary.
 * Content before this point is "stable" and can be memoized.
 *
 * Find the last closed block boundary so everything before it is final and
 * only the tail re-parses per delta. We check multiple boundary types:
 * - Closed backtick or tilde code fences
 * - Double-newline paragraph breaks
 * - Completed list items (line starting with dash, bullet, or 1. followed by \n)
 * - Heading boundaries (# ...\n)
 */
interface FenceScanResult {
  unclosedStart: number;
  lastClosedEnd: number;
}

/** Scan block fences without treating inline backticks or tildes as fences. */
function scanFences(content: string): FenceScanResult {
  let open: { marker: "`" | "~"; length: number; start: number } | null = null;
  let lastClosedEnd = -1;
  let lineStart = 0;

  while (lineStart <= content.length) {
    const newline = content.indexOf("\n", lineStart);
    const lineEnd = newline >= 0 ? newline : content.length;
    const rawLine = content.slice(lineStart, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const completeLineEnd = newline >= 0 ? newline + 1 : content.length;

    if (open) {
      const close = /^ {0,3}(`+|~+)[\t ]*$/.exec(line);
      if (
        close
        && close[1][0] === open.marker
        && close[1].length >= open.length
      ) {
        open = null;
        lastClosedEnd = completeLineEnd;
      }
    } else {
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (opening) {
        open = {
          marker: opening[1][0] as "`" | "~",
          length: opening[1].length,
          start: lineStart,
        };
      }
    }

    if (newline < 0) break;
    lineStart = newline + 1;
  }

  return {
    unclosedStart: open?.start ?? -1,
    lastClosedEnd,
  };
}

export function findStableSplitPoint(content: string): number {
  const fenceScan = scanFences(content);
  const openFenceStart = fenceScan.unclosedStart;
  // Paragraph/list boundaries inside a still-open code fence are not stable
  // Markdown boundaries.  Restrict every candidate below to the content that
  // precedes the opening fence; the entire growing code block then stays in
  // the cheap PlainCodeBlock tail until its closing fence arrives.
  const stableCandidate = openFenceStart >= 0
    ? content.slice(0, openFenceStart)
    : content;
  let bestSplit = -1;

  // A validated closing fence is stable with or without a final newline. If
  // another fence remains open, only retain closes before that opening.
  if (
    fenceScan.lastClosedEnd >= 0
    && fenceScan.lastClosedEnd <= stableCandidate.length
  ) {
    bestSplit = Math.max(bestSplit, fenceScan.lastClosedEnd);
  }

  // Double-newline paragraph break
  const paraBreak = stableCandidate.lastIndexOf("\n\n");
  if (paraBreak >= 0) bestSplit = Math.max(bestSplit, paraBreak + 2);

  // Heading boundary: line starting with # followed by newline
  const headingEnd = stableCandidate.lastIndexOf("\n# ");
  if (headingEnd >= 0) {
    const headingNewline = stableCandidate.indexOf("\n", headingEnd + 3);
    if (headingNewline >= 0) bestSplit = Math.max(bestSplit, headingNewline + 1);
  }

  // Completed list item: - text\n or * text\n or 1. text\n
  const listPattern = /(?:^|\n)(?:[-*]|\d+\.)\s+.+\n/g;
  let lastListMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = listPattern.exec(stableCandidate)) !== null) {
    lastListMatch = match;
  }
  if (lastListMatch) {
    bestSplit = Math.max(bestSplit, lastListMatch.index + lastListMatch[0].length);
  }

  // Don't split if the stable part is too small (< 100 chars)
  return bestSplit > 100 ? bestSplit : 0;
}

interface MarkdownDocument {
  source: string;
  references: PreparedVisualizationMarkdown["references"];
  parts: Map<number, MarkdownHtmlNode>;
  footer: MarkdownHtmlNode;
}

/** Parse shared definitions once, then keep the existing keyed block owners. */
function prepareMarkdownDocument(content: string, parts: MarkdownPart[], plugins: MarkdownRemarkPlugins, scopeId: string,
  visualizations: boolean, isStreaming: boolean): MarkdownDocument {
  const prepare = (source: string) => prepareOrdinaryVisualizationMarkdown(normalizeMarkdownSource(source), {
    original: source, enabled: visualizations, isStreaming, partStart: 0,
  });
  const visualization = prepare(content);
  const documentPlugins: MarkdownRemarkPlugins = visualization.references.size
    ? [...plugins, [remarkOrdinaryVisualizations, visualization.references]] : plugins;
  // This is ReactMarkdown's processor chain, including its raw-HTML policy.
  const processor = unified().use(remarkParse).use(documentPlugins)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use([...rehypePlugins, [scopeMarkdownFootnotes, { scopeId }]] as MarkdownRehypePlugins);
  const tree = processor.runSync(processor.parse(visualization.content), visualization.content) as MarkdownHtmlNode;
  const roots = new Map<number, MarkdownHtmlNode>(parts.map(part => [part.start, { type: "root", children: [] }]));
  const originalOffsets = content === visualization.content ? undefined : sourceOffsets(content, visualization.content);
  const footer: MarkdownHtmlNode = { type: "root", children: [] };
  let current = parts[0]?.start;
  for (const child of tree.children ?? []) {
    // Footnotes are emitted once after the full document. They must not be
    // duplicated per piece or swallowed by a standalone code-fence fast path.
    if (child.tagName === "section" && child.properties?.dataFootnotes) {
      footer.children!.push(child);
      continue;
    }
    const transformedOffset = child.position?.start.offset;
    if (transformedOffset !== undefined) {
      const offset = originalOffsets?.[transformedOffset] ?? transformedOffset;
      for (const part of parts) if (part.start <= offset) current = part.start;
    }
    if (current !== undefined) roots.get(current)?.children!.push(child);
  }
  return { source: visualization.content, references: visualization.references, parts: roots, footer };
}

/** Memoized renderer for the stable (completed) portion of streaming content. */
const StableMarkdown = memo(({ content, components, plugins, visualizationReferences, parsedTree }: {
  content: string; components: MarkdownComponents; plugins: MarkdownRemarkPlugins;
  visualizationReferences?: PreparedVisualizationMarkdown["references"];
  parsedTree?: MarkdownHtmlNode;
}) => {
  const resources = useContext(MarkdownResourceContext);
  const { scopeId } = useContext(MarkdownRenderContext)!;
  const scopedRehypePlugins = useMemo<MarkdownRehypePlugins>(() => [...rehypePlugins, [scopeMarkdownFootnotes, { scopeId }]], [scopeId]);
  const renderedRehypePlugins = useMemo<MarkdownRehypePlugins>(() => parsedTree
    ? [() => () => parsedTree] : scopedRehypePlugins, [parsedTree, scopedRehypePlugins]);
  const urlTransform = useCallback((url: string, key: string) => key === "src" && visualizationReferences?.has(url)
    ? url : markdownUrlTransform(url, key, resources), [resources, visualizationReferences]);
  return (
    <ReactMarkdown remarkPlugins={parsedTree ? undefined : plugins} rehypePlugins={renderedRehypePlugins} components={components} urlTransform={urlTransform}>
      {parsedTree ? "" : content}
    </ReactMarkdown>
  );
});
StableMarkdown.displayName = "StableMarkdown";

export const MarkdownRenderer = memo(StreamingMarkdownView);

export interface MarkdownFrontmatterEntry {
  key: string;
  value: string;
}

/** Parse leading YAML frontmatter (`---\n...\n---`) into display entries and remaining Markdown body. */
export function parseMarkdownFrontmatter(content: string): {
  entries: MarkdownFrontmatterEntry[];
  body: string;
} | null {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) return null;
  const rawBlock = match[1];
  const lines = rawBlock.split(/\r?\n/);
  const entries: MarkdownFrontmatterEntry[] = [];
  let current: MarkdownFrontmatterEntry | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const keyValue = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/.exec(rawLine);
    if (keyValue) {
      const value = keyValue[2].trim().replace(/^(['"])(.*)\1$/, "$2");
      current = { key: keyValue[1], value };
      entries.push(current);
      continue;
    }
    if (current && /^[ \t]+/.test(rawLine)) {
      const item = trimmed.replace(/^-\s*/, "").replace(/^(['"])(.*)\1$/, "$2");
      current.value = current.value ? `${current.value}, ${item}` : item;
      continue;
    }
    // Non-YAML prose inside `--- ... ---` is a horizontal rule section, not frontmatter.
    return null;
  }
  if (entries.length === 0) return null;
  return { entries, body: content.slice(match[0].length) };
}

const MarkdownFrontmatterCard = memo(({ entries }: { entries: MarkdownFrontmatterEntry[] }) => {
  const { t } = useI18n();
  return (
    <details className="md-frontmatter-card" data-testid="md-frontmatter-card" data-markdown-copy="exclude">
      <summary className="md-frontmatter-summary">
        <span>{t("markdownMetadata.title")}</span>
        <span className="md-frontmatter-count">{t("markdownMetadata.fieldCount", { count: entries.length })}</span>
      </summary>
      <dl className="md-frontmatter-list">
        {entries.map((entry, idx) => (
          <div key={`${entry.key}-${idx}`} style={{ display: "contents" }}>
            <dt>{entry.key}</dt>
            <dd>{entry.value || "—"}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
});
MarkdownFrontmatterCard.displayName = "MarkdownFrontmatterCard";

const EMPTY_VISUALIZATION_REFERENCES: PreparedVisualizationMarkdown["references"] = new Map();

function serializeHastStructure(node: MarkdownHtmlNode): string {
  const parts: string[] = [node.type];
  if (node.tagName) parts.push(`<${node.tagName}>`);
  if (node.value) parts.push(JSON.stringify(node.value));
  if (node.properties) {
    const keys = Object.keys(node.properties).sort();
    for (const key of keys) {
      parts.push(`${key}=${JSON.stringify(node.properties[key])}`);
    }
  }
  if (node.children?.length) {
    parts.push("[");
    for (const child of node.children) parts.push(serializeHastStructure(child));
    parts.push("]");
  }
  return parts.join("|");
}

function sameStringArray(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const MarkdownPiece = memo(({ part, scopeId, resolved, plugins, openFence = -1, streamingTail = false,
  renderInlineVisualizations, allowVisualizationInteractions = false, allowWideBlocks = false, direction = "auto",
  parsedTree, documentReferences, documentSource }: {
  part: MarkdownPart; scopeId: string; resolved: ResolvedTheme; plugins: MarkdownRemarkPlugins; openFence?: number; streamingTail?: boolean;
  renderInlineVisualizations?: OrdinaryVisualizationRenderer; allowVisualizationInteractions?: boolean; allowWideBlocks?: boolean; direction?: "auto" | "ltr" | "rtl";
  parsedTree?: MarkdownHtmlNode;
  documentReferences?: PreparedVisualizationMarkdown["references"];
  documentSource?: string;
}) => {
  const resources = useContext(MarkdownResourceContext);
  const headingId = useMemo(() => createMarkdownHeadingIdAssigner(`${scopeId}-p${part.start}`), [scopeId, part.start]);
  const fence = useMemo(() => {
    if (!part.fence) return undefined;
    if (openFence !== 0) {
      const tree = fromMarkdown(part.content);
      const node = tree.children[0];
      if (tree.children.length !== 1 || node?.type !== "code") return undefined;
      return { text: node.value, language: node.lang?.match(/^\S+/)?.[0] };
    }
    const newline = part.content.indexOf("\n");
    const openingLine = newline < 0 ? part.content : part.content.slice(0, newline);
    const language = /^ {0,3}(?:`{3,}|~{3,})(.*)/.exec(openingLine)?.[1].trim();
    const text = newline < 0 ? "" : part.content.slice(newline + 1).replace(/\n$/, "");
    return { text, language };
  }, [part, openFence]);
  const visualization = useMemo(() => parsedTree
    ? { content: documentSource ?? part.content, references: documentReferences ?? EMPTY_VISUALIZATION_REFERENCES }
    : prepareOrdinaryVisualizationMarkdown(
      fence ? part.content : normalizeMarkdownSource(part.content), {
        original: part.content, enabled: Boolean(renderInlineVisualizations) && !fence,
        isStreaming: streamingTail, partStart: part.start,
      }), [part.content, part.start, fence, renderInlineVisualizations, streamingTail, parsedTree, documentSource, documentReferences]);
  const renderContext = useMemo(() => ({ resolvedTheme: resolved, scopeId, headingId, streamingTail,
    source: visualization.content, allowWideBlocks, direction }), [resolved, scopeId, headingId, streamingTail, visualization.content, allowWideBlocks, direction]);
  const piecePlugins = useMemo<MarkdownRemarkPlugins>(() => visualization.references.size
    ? [...plugins, [remarkOrdinaryVisualizations, visualization.references]] : plugins,
  [plugins, visualization.references]);
  headingId.reset();
  if (fence) {
    return <MarkdownCodeFence text={fence.text} language={fence.language} resolvedTheme={resolved}
      isCodeFenceOpen={Boolean(streamingTail && openFence === 0)} allowWideBlocks={allowWideBlocks} />;
  }
  return <MarkdownRenderContext.Provider value={renderContext}>
    <OrdinaryVisualizationScope references={visualization.references} renderer={renderInlineVisualizations}
      owner={{ displayThreadId: resources.conversationId, turnId: resources.turnId, sourceThreadId: resources.sourceThreadId }}
      isStreaming={streamingTail} allowInteractions={allowVisualizationInteractions}>
      <StableMarkdown content={visualization.content} components={markdownComponents} plugins={piecePlugins}
        visualizationReferences={visualization.references} parsedTree={parsedTree} />
    </OrdinaryVisualizationScope>
  </MarkdownRenderContext.Provider>;
});

function StreamingMarkdownView({ content, isStreaming, citations, workspaceRoot, documentDirectory, conversationId, turnId, sourceThreadId,
  renderInlineVisualizations, allowVisualizationInteractions, knownFilePaths, fileOwner, openFileLinksInSidePanel, allowWideBlocks = false, allowPlayableMedia = true, allowBracketMath = true, serializedParagraphs = false, direction = "auto" }: Props) {
  const sanitizedContent = withoutCodeCommentDirectives(content);
  const frontmatter = useMemo(() => parseMarkdownFrontmatter(sanitizedContent), [sanitizedContent]);
  const bodyContent = frontmatter ? frontmatter.body : sanitizedContent;
  const resolved = useResolvedTheme();
  const rawId = useId();
  const scopeId = useMemo(() => `md-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`, [rawId]);
  const partition = useRef(new StreamingMarkdownPartition());
  const initiallySettled = useRef(!isStreaming);
  const view = useMemo(() => initiallySettled.current
    ? { parts: [], tail: { start: 0, content: bodyContent }, openFence: -1, wholeDocument: true }
    : partition.current.push(bodyContent), [bodyContent]);
  // Large semantic blocks remain whole; defer their parsing so input and
  // process updates can paint first. Settlement always consumes exact text.
  const deferredTail = useDeferredValue(view.tail);
  const tail = isStreaming && view.tail.content.length > 8192 && deferredTail.start === view.tail.start ? deferredTail : view.tail;
  const partitionTail = view.wholeDocument && "partitionTail" in view ? view.partitionTail : tail;
  const stablePathsRef = useRef<string[] | undefined>(knownFilePaths);
  if (!sameStringArray(stablePathsRef.current, knownFilePaths)) {
    stablePathsRef.current = knownFilePaths ? [...knownFilePaths] : undefined;
  }
  const stableKnownFilePaths = stablePathsRef.current;
  const resources = useMemo(() => ({ workspaceRoot, documentDirectory, conversationId, turnId, sourceThreadId, fileOwner, openFileLinksInSidePanel, allowPlayableMedia,
    knownFilePaths: stableKnownFilePaths }), [workspaceRoot, documentDirectory, conversationId, turnId, sourceThreadId, fileOwner, openFileLinksInSidePanel, allowPlayableMedia, stableKnownFilePaths]);
  const boundCitationIndexes = useMemo(() => new Set(
    (citations ?? []).flatMap((citation, index) => citation.source || citation.url ? [index + 1] : []),
  ), [citations]);
  const smartPunctuation = useAppStore((s) => s.workbenchPreferences.smartPunctuation);
  const baseRemarkPlugins = allowBracketMath ? remarkPlugins : remarkPluginsWithoutBracketMath;
  const plugins = useMemo<MarkdownRemarkPlugins>(() => {
    const fileRefs: MarkdownRemarkPlugins[number] = [linkifyBareFileReferences, resources];
    let resolvedPlugins: MarkdownRemarkPlugins = boundCitationIndexes.size
      ? [...baseRemarkPlugins, fileRefs, [removeCitationMarkers, boundCitationIndexes]]
      : [...baseRemarkPlugins, fileRefs];
    if (smartPunctuation) {
      resolvedPlugins = [...resolvedPlugins, remarkSmartPunctuation as MarkdownRemarkPlugins[number]];
    }
    return serializedParagraphs ? [...resolvedPlugins, remarkSerializedParagraphBlankLines as MarkdownRemarkPlugins[number]] : resolvedPlugins;
  }, [baseRemarkPlugins, boundCitationIndexes, resources, serializedParagraphs, smartPunctuation]);
  const rawDocument = useMemo(() => view.wholeDocument && !initiallySettled.current
    ? prepareMarkdownDocument(tail.content, [...view.parts, partitionTail].filter(part => part.content.trim()), plugins,
      scopeId, Boolean(renderInlineVisualizations), Boolean(isStreaming)) : undefined,
  [view.wholeDocument, tail.content, view.parts, view.parts.length, partitionTail, plugins, scopeId, renderInlineVisualizations, isStreaming]);
  // Preserve object identity of unchanged committed part HAST roots across
  // whole-document re-parses so memoized committed blocks never re-reconcile.
  const stablePartTreesRef = useRef<{
    cacheKey: unknown[];
    entries: Map<number, { sig: string; tree: MarkdownHtmlNode }>;
  }>({ cacheKey: [], entries: new Map() });
  const stableDocument = useMemo(() => {
    if (!rawDocument) {
      stablePartTreesRef.current.entries.clear();
      return undefined;
    }
    const nextCacheKey = [scopeId, plugins, renderInlineVisualizations];
    const prevKey = stablePartTreesRef.current.cacheKey;
    if (prevKey.length !== nextCacheKey.length || prevKey.some((item, i) => item !== nextCacheKey[i])) {
      stablePartTreesRef.current.entries.clear();
      stablePartTreesRef.current.cacheKey = nextCacheKey;
    }
    const stableParts = new Map<number, MarkdownHtmlNode>();
    for (const [start, tree] of rawDocument.parts.entries()) {
      const sig = serializeHastStructure(tree);
      const cached = stablePartTreesRef.current.entries.get(start);
      if (cached && cached.sig === sig) {
        stableParts.set(start, cached.tree);
      } else {
        stablePartTreesRef.current.entries.set(start, { sig, tree });
        stableParts.set(start, tree);
      }
    }
    const footerSig = serializeHastStructure(rawDocument.footer);
    const cachedFooter = stablePartTreesRef.current.entries.get(-1);
    const stableFooter = cachedFooter && cachedFooter.sig === footerSig
      ? cachedFooter.tree
      : (() => {
          stablePartTreesRef.current.entries.set(-1, { sig: footerSig, tree: rawDocument.footer });
          return rawDocument.footer;
        })();
    return {
      source: rawDocument.source,
      references: rawDocument.references.size ? rawDocument.references : EMPTY_VISUALIZATION_REFERENCES,
      parts: stableParts,
      footer: stableFooter,
    };
  }, [rawDocument, scopeId, plugins, renderInlineVisualizations]);
  const documentReferences = stableDocument?.references.size ? stableDocument.references : undefined;
  const documentSource = stableDocument?.references.size ? stableDocument.source : undefined;
  const footer = useMemo<MarkdownPart>(() => ({ start: -1, content: "" }), []);
  // Completed blocks and the mutable tail share one keyed child list. Moving
  // a finished block under another component remounted its measured DOM.
  const committed = view.parts.map((part) => (
    <MarkdownPiece
      key={part.start}
      part={part}
      scopeId={scopeId}
      resolved={resolved}
      plugins={plugins}
      renderInlineVisualizations={renderInlineVisualizations}
      allowVisualizationInteractions={allowVisualizationInteractions}
      allowWideBlocks={allowWideBlocks}
      direction={direction}
      parsedTree={stableDocument?.parts.get(part.start)}
      documentReferences={documentReferences}
      documentSource={documentSource}
    />
  ));
  const galleryOwnerKey = resources.conversationId ?? resources.sourceThreadId ?? "";
  return <MarkdownResourceContext.Provider value={resources}><MarkdownImageGalleryProvider ownerKey={galleryOwnerKey}><div key={galleryOwnerKey} id={scopeId} dir={direction} className="md-body"
    data-serialized-paragraphs={serializedParagraphs ? "true" : undefined}>
    {frontmatter && <MarkdownFrontmatterCard entries={frontmatter.entries} />}
    {[...committed, partitionTail.content.trim() && <MarkdownPiece key={partitionTail.start} part={partitionTail} openFence={isStreaming ? view.openFence : -1}
      streamingTail={Boolean(isStreaming)} scopeId={scopeId} resolved={resolved} plugins={plugins}
      renderInlineVisualizations={renderInlineVisualizations} allowVisualizationInteractions={allowVisualizationInteractions} allowWideBlocks={allowWideBlocks} direction={direction}
      parsedTree={stableDocument?.parts.get(partitionTail.start)} documentReferences={documentReferences} documentSource={documentSource} />,
    Boolean(stableDocument?.footer.children?.length) && <MarkdownPiece key="document-footer" part={footer} scopeId={scopeId} resolved={resolved}
      plugins={plugins} allowWideBlocks={allowWideBlocks} direction={direction} parsedTree={stableDocument?.footer}
      documentReferences={documentReferences} documentSource={documentSource} />]}
  </div></MarkdownImageGalleryProvider></MarkdownResourceContext.Provider>;
}

MarkdownRenderer.displayName = "MarkdownRenderer";
