import { Schema, type Attrs, type DOMOutputSpec, type Node, type NodeSpec, type MarkSpec } from "prosemirror-model";
import { nativePromptBrowserTab, nativePromptReferenceLink, nativePromptSkillAppearance,
  nativePromptTask, nativePromptThreadLink, normalizeNativeEditableLink, restoreNativePromptReference } from "./visualization-prompt-references";

declare module "prosemirror-model" {
  interface AttributeSpec {
    clipboard?: boolean;
  }
}

const requiredString = { validate: "string" };
const emptyString = { validate: "string", default: "" };
const nullableString = { validate: "string|null", default: null };
const falseBoolean = { validate: "boolean", default: false };

/** HRo6's real span/label and authored prompt-link attributes. */
function mentionDOM(node: Node, text: string, attributes: Record<string, string> = {}, options: {
  weight?: "medium" | "inherit"; tone?: string; layout?: string; interactive?: boolean;
} = {}): DOMOutputSpec {
  const link = nativePromptReferenceLink(node);
  return ["span", { class: "Mention-hIgCkC mc-visualization-prompt-mention", "data-appearance": "inline-mention",
    "data-layout": options.layout ?? "inline-flow", "data-font-weight": options.weight ?? "medium",
    "data-tone": options.tone ?? "accent", ...(options.interactive ? { "data-interactive": "", tabindex: "0" } : {}),
    "data-underline-on-hover": "", ...(link ? { "data-prompt-link-label": link.text, "data-prompt-link-href": link.href } : {}),
    ...attributes }, ["span", { class: "Label-arpLwJ mc-visualization-prompt-mention-label" }, text]];
}

function mentionSpec(attrs: NodeSpec["attrs"], render: (node: Node) => DOMOutputSpec): NodeSpec {
  return { attrs, inline: true, inlineMention: true, group: "inline", draggable: false,
    selectable: false, toDOM: render };
}

function namedMention(kind: "skill" | "browser-skill" | "app" | "plugin"): NodeSpec {
  const prefix = `${kind}-mention`;
  return mentionSpec({ name: requiredString, displayName: emptyString, path: requiredString,
    description: requiredString, iconSmall: emptyString, brandColor: emptyString,
    ...(kind === "skill" ? { promptLinkLabel: emptyString, executorSkillSource: nullableString, cloudSkillUri: nullableString } : {}),
    ...(kind === "skill" || kind === "browser-skill" ? { skillIcon: nullableString } : {}),
    ...(kind === "plugin" ? { computerUseAppMentionPath: emptyString } : {}),
  }, node => {
    const appearance = kind === "skill" ? nativePromptSkillAppearance(node.attrs.promptLinkLabel || `$${node.attrs.name}`) : null;
    const text = appearance?.displayName || node.attrs.displayName || node.attrs.name;
    return mentionDOM(node, text, { [`${prefix}-name`]: node.attrs.name, [`${prefix}-display-name`]: text,
      [`${prefix}-path`]: node.attrs.path, [`${prefix}-icon`]: node.attrs.iconSmall,
      [`${prefix}-brand-color`]: node.attrs.brandColor,
      ...(node.attrs.skillIcon ? { "data-skill-icon": node.attrs.skillIcon } : {}),
      ...(node.attrs.cloudSkillUri ? { "data-cloud-skill-uri": node.attrs.cloudSkillUri } : {}),
    }, { interactive: true });
  });
}

/** scv1 basic schema; formatting/list/table nodes and marks stay absent. */
export function createVisualizationPromptSchema(): Schema {
  let schema: Schema;
  const mentions: Record<string, NodeSpec> = {
    atMention: mentionSpec({ label: requiredString, path: requiredString, fsPath: requiredString }, node =>
      mentionDOM(node, node.attrs.label, { "at-mention-label": node.attrs.label, "at-mention-path": node.attrs.path,
        "at-mention-fs-path": node.attrs.fsPath }, { interactive: true })),
    agentMention: mentionSpec({ name: requiredString, displayName: emptyString, conversationId: { default: null }, path: requiredString }, node =>
      mentionDOM(node, `@${node.attrs.displayName || node.attrs.name}`, { "agent-mention-name": node.attrs.name,
        "agent-mention-display-name": node.attrs.displayName || node.attrs.name, "agent-mention-path": node.attrs.path,
        ...(node.attrs.conversationId === null ? {} : { "agent-mention-conversation-id": node.attrs.conversationId }) }, { interactive: true })),
    skillMention: namedMention("skill"), browserSkillMention: namedMention("browser-skill"),
    appMention: namedMention("app"), pluginMention: namedMention("plugin"),
    chatGptSystemHint: mentionSpec({ label: requiredString, systemHint: requiredString }, node => mentionDOM(node, node.attrs.label)),
    richLink: { ...mentionSpec({ displayText: requiredString, href: requiredString, sourceAppId: requiredString,
      isLoading: { default: false }, loadingDisplayText: nullableString, serializeAsUrl: falseBoolean,
      literalMarkdownOccurrenceId: { default: null, validate: "number|null", clipboard: false },
      literalMarkdownSource: { ...nullableString, clipboard: false }, markdownSourceEnd: { default: null, validate: "number|null", clipboard: false },
      markdownSourceStart: { default: null, validate: "number|null", clipboard: false }, libraryFileId: { ...nullableString, clipboard: false },
    }, node => {
      const loading = node.attrs.isLoading === true, thread = nativePromptThreadLink(node.attrs.href) !== null;
      return mentionDOM(node, loading ? node.attrs.loadingDisplayText ?? node.attrs.displayText : node.attrs.displayText,
        { "rich-link-display-text": node.attrs.displayText, "rich-link-href": node.attrs.href,
          "rich-link-source-app-id": node.attrs.sourceAppId, title: node.attrs.href,
          ...(loading ? { "rich-link-loading": "", "aria-busy": "true" } : {
            role: thread ? "link" : "button", tabindex: "0", ...(thread ? {} : { "aria-expanded": "false", "aria-haspopup": "dialog" }) }) },
        { interactive: !loading });
    }), atom: true },
    resourceMention: mentionSpec({ connectorId: emptyString, linkId: emptyString, brandColor: emptyString, iconSmall: emptyString,
      resourceUri: requiredString, server: requiredString, title: requiredString }, node => mentionDOM(node, node.attrs.title,
      { "resource-mention-resource-uri": node.attrs.resourceUri, "resource-mention-server": node.attrs.server,
        "resource-mention-title": node.attrs.title, "resource-mention-connector-id": node.attrs.connectorId,
        "resource-mention-link-id": node.attrs.linkId, "resource-mention-icon-small": node.attrs.iconSmall }, { interactive: true })),
    browserTabMention: mentionSpec({ faviconUrl: emptyString, path: requiredString }, node => {
      const tab = nativePromptBrowserTab(node.attrs.path);
      const label = tab?.label || String(node.attrs.path || "Tab");
      const ariaLabel = tab ? `${tab.label} ${tab.url}` : label;
      return mentionDOM(node, label.length > 60 ? `${label.slice(0, 59)}…` : label,
        { "browser-tab-mention-path": node.attrs.path, "browser-tab-mention-favicon-url": node.attrs.faviconUrl,
          "aria-label": ariaLabel, role: "group", tabindex: "0" }, { interactive: true });
    }),
    chatGptConversationMention: mentionSpec({ conversationId: requiredString, path: requiredString, title: requiredString }, node =>
      mentionDOM(node, node.attrs.title, { "chatgpt-conversation-mention-conversation-id": node.attrs.conversationId,
        "chatgpt-conversation-mention-path": node.attrs.path, "chatgpt-conversation-mention-title": node.attrs.title }, { interactive: true })),
    chatGptLibraryFileMention: { ...mentionSpec({ entrypoint: nullableString, fileId: emptyString, libraryArtifactType: emptyString,
      libraryFileId: requiredString, mimeType: emptyString, serializeAsUrl: falseBoolean, sourceUrl: emptyString, title: requiredString }, node =>
      mentionDOM(node, node.attrs.title, { "chatgpt-library-file-mention-id": node.attrs.libraryFileId,
        "chatgpt-library-file-mention-title": node.attrs.title, "chatgpt-library-file-mention-file-id": node.attrs.fileId,
        "chatgpt-library-file-mention-mime-type": node.attrs.mimeType, "chatgpt-library-file-mention-artifact-type": node.attrs.libraryArtifactType,
        role: "button", tabindex: "0", "aria-label": node.attrs.title }, { tone: "file-reference", layout: "selection-pill", interactive: true })), inlineMention: false },
    chatGptReferenceImageMention: { ...mentionSpec({ referenceImageId: requiredString, title: requiredString,
      assetPointer: nullableString, thumbnailAssetPointer: nullableString }, node =>
      mentionDOM(node, node.attrs.title, {}, { tone: "file-reference", weight: "inherit" })), atom: true },
    sitesProjectMention: mentionSpec({ path: requiredString, title: requiredString }, node => mentionDOM(node, node.attrs.title,
      { "sites-project-mention-path": node.attrs.path, "sites-project-mention-title": node.attrs.title })),
    pageReferenceMention: mentionSpec({ path: requiredString, title: requiredString }, node => mentionDOM(node, node.attrs.title,
      { "page-reference-mention-path": node.attrs.path, "page-reference-mention-title": node.attrs.title })),
    pageTaskMention: { ...mentionSpec({ path: requiredString }, node => mentionDOM(node,
      nativePromptTask(node.attrs.path)?.orbit === undefined ? "@ChatGPT" : "@dot", { "page-task-mention-path": node.attrs.path }, { tone: "neutral" })),
      leafText: node => nativePromptTask(node.attrs.path)?.orbit === undefined ? "@ChatGPT" : "@dot" },
    officeSheetReference: { ...mentionSpec({ path: requiredString, title: requiredString }, node => ["span", {
      "data-prompt-link-label": node.attrs.title, "data-prompt-link-href": node.attrs.path }, node.attrs.title]),
      leafText: node => node.attrs.title, toPromptLink: (node: Node) => ({ text: node.attrs.title, href: node.attrs.path }) },
  };
  for (const [name, spec] of Object.entries(mentions)) {
    spec.parseDOM = [{ tag: "span[data-prompt-link-label][data-prompt-link-href]", getAttrs(element) {
      const label = element.getAttribute("data-prompt-link-label")!, path = element.getAttribute("data-prompt-link-href")!;
      const restored = restoreNativePromptReference(schema, { label, path, start: 0, end: 0 });
      return restored?.type.name === name ? restored.attrs : false;
    } }, ...(name === "richLink" ? [{ tag: "span[rich-link-display-text][rich-link-href][rich-link-source-app-id]",
      getAttrs: (element: HTMLElement): Attrs => ({ displayText: element.getAttribute("rich-link-display-text"),
        href: element.getAttribute("rich-link-href"), sourceAppId: element.getAttribute("rich-link-source-app-id") }) }] : [])];
  }
  const link: MarkSpec = { attrs: { href: nullableString, title: { default: null }, disabled: { default: false },
    isAutolink: { default: false }, isGeneratedAutolink: falseBoolean, sourceAppId: nullableString,
    literalMarkdownOccurrenceId: { default: null, validate: "number|null", clipboard: false },
    literalMarkdownSource: { ...nullableString, clipboard: false } }, inclusive: false,
    parseDOM: [{ tag: "a[href]", getAttrs: element => {
      const href = normalizeNativeEditableLink(element.getAttribute("href") ?? "");
      return href === null ? false : { href, title: element.getAttribute("title"),
        isAutolink: element.hasAttribute("data-rich-text-autolink"), isGeneratedAutolink: element.hasAttribute("data-rich-text-generated-autolink") };
    } }, { tag: "span[text-link-href]", getAttrs: element => {
      const href = normalizeNativeEditableLink(element.getAttribute("text-link-href") ?? "");
      return href === null ? false : { href, title: element.getAttribute("text-link-title"),
        isAutolink: element.hasAttribute("data-breakable-url"), isGeneratedAutolink: element.hasAttribute("data-rich-text-generated-autolink") };
    } }], toDOM: mark => {
      const interactive = mark.attrs.href !== null && mark.attrs.isAutolink !== true;
      return ["span", { class: "Mention-hIgCkC mc-visualization-prompt-mention", "data-appearance": "inline-mention",
        "data-layout": "inline-flow", "data-font-weight": interactive ? "inherit" : "medium", "data-tone": "accent",
        "rich-link-source-app-id": mark.attrs.sourceAppId ?? "", "data-underline-on-hover": "",
        ...(interactive ? { "data-interactive": "", "aria-expanded": "false", "aria-haspopup": "dialog", role: "button",
          tabindex: "0", title: mark.attrs.href } : { "data-breakable-url": "" }),
        ...(typeof mark.attrs.href === "string" ? { "text-link-href": mark.attrs.href } : {}),
        ...(typeof mark.attrs.title === "string" ? { "text-link-title": mark.attrs.title } : {}),
        ...(mark.attrs.isGeneratedAutolink ? { "data-rich-text-generated-autolink": "" } : {}) },
      ["span", { class: "Label-arpLwJ mc-visualization-prompt-mention-label" }, 0]];
    } };
  schema = new Schema({ nodes: { doc: { content: "block+" }, paragraph: { content: "inline*", group: "block",
    parseDOM: [{ tag: "p" }], toDOM: () => ["p", { dir: "auto" }, 0] },
    code_block: { attrs: { autoDetectLanguage: { default: true }, language: { default: null } }, code: true,
      content: "text*", defining: true, group: "block", marks: "", parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
      toDOM: node => ["pre", { "data-composer-code-block": "", dir: "ltr" }, ["code", { class: "hljs", spellcheck: "false",
        ...(node.attrs.language === null ? {} : { "data-language": node.attrs.language }) }, 0]] }, text: { group: "inline" }, ...mentions }, marks: { link } });
  return schema;
}
